# frozen_string_literal: true

# Runs Minitest for the serve input of the bored-ci worker: it loads each test file once, in the same process, and runs
# each batch with only the test classes of its files, so batches skip loading the application. It reads each batch on
# standard input as a JSON array of tasks on a line and replies on file descriptor 3, first with ready, then with a JSON
# array of the tasks that failed in each batch. A task is a test file or a directory of _test.rb files. Its arguments,
# such as --seed or --name, go to every batch.

require 'json'
require 'minitest'

begin
  replies = IO.new(3, 'w')
rescue Errno::EBADF, ArgumentError
  # Ruby keeps file descriptor 3 for itself when the worker did not open it.
  abort 'Run this adapter with the serve input of the bored-ci worker, which reads its replies on file descriptor 3.'
end
replies.sync = true

# Test helpers that require minitest/autorun must not run every test again when the adapter exits.
Minitest.class_variable_set(:@@installed_at_exit, true)
# Test files require their helpers from test and lib, as rake test and rails test let them.
%w[lib test].reverse_each { |dir| $LOAD_PATH.unshift(File.expand_path(dir)) if File.directory?(dir) }
Minitest.load_plugins

# Collects the names of the test classes that failed in a batch.
module BoredCI
  class << self
    attr_accessor :failed
  end

  def self.minitest_plugin_init(_options)
    Minitest.reporter << Recorder.new
  end

  class Recorder < Minitest::AbstractReporter
    def record(result)
      BoredCI.failed << result.klass unless result.passed? || result.skipped?
    end
  end
end
Minitest.register_plugin(BoredCI)

# The test classes of each test file, loaded once, or nil for a file that did not load.
classes = {}
load_file = lambda do |file|
  classes.fetch(file) do
    before = Minitest::Runnable.runnables.dup
    begin
      load file
      classes[file] = Minitest::Runnable.runnables - before
    rescue Exception => e
      warn "#{file} did not load: #{e.class}: #{e.message}", *e.backtrace&.first(10)
      classes[file] = nil
    end
  end
end
every = Minitest::Runnable.runnables.dup

replies.puts 'ready'
$stdin.each_line do |line|
  tasks = JSON.parse(line)
  files = tasks.to_h do |task|
    path = File.expand_path(task)
    [task, File.directory?(path) ? Dir.glob(File.join(path, '**', '*_test.rb')) : [path]]
  end
  loaded = files.transform_values { |paths| paths.map { |path| load_file.call(path) } }
  every |= loaded.values.flatten(1).compact.flatten
  broken = loaded.select { |_, list| list.include?(nil) }.keys
  batch = loaded.values.flatten.compact
  Minitest::Runnable.runnables.replace(batch.uniq)
  BoredCI.failed = []
  passed = Minitest.run(ARGV.dup)
  Minitest::Runnable.runnables.replace(every)
  names = BoredCI.failed.to_set
  failed = tasks.select { |task| broken.include?(task) || loaded[task].flatten.compact.any? { |k| names.include?(k.name) } }
  # Errors outside tests, such as in an after_run hook, fail the whole batch.
  failed = tasks if !passed && failed.empty?
  replies.puts JSON.generate(failed)
end
