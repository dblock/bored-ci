# frozen_string_literal: true

# Runs Minitest for the serve input of the bored-ci worker: it loads each test file once, in the same process, and runs
# each batch with only the test classes of its files, so batches skip loading the application. It reads each batch on
# standard input as a JSON array of tasks on a line and replies on file descriptor 3, first with ready, then for each
# batch with the tasks that failed, the seconds that the tests of each task took, and the seed that ordered them. A
# task is a test file, a directory of _test.rb files, or a test file and the name of one of its tests, such as
# test/user_test.rb:test_name. Its arguments, such as --seed or --name, go to every batch.

require 'json'
require 'minitest'

begin
  # On Windows, where file descriptor 3 does not reach the adapter, the worker takes the replies on a port instead.
  address = ENV['BORED_CI_REPLIES'].to_s
  replies = if address.empty?
              IO.new(3, 'w')
            else
              require 'socket'
              TCPSocket.new(*address.split(':'))
            end
rescue Errno::EBADF, ArgumentError
  # Ruby keeps file descriptor 3 for itself when the worker did not open it.
  abort 'Run this adapter with the serve input of the bored-ci worker, which reads its replies on file descriptor 3.'
end
replies.sync = true

# Test helpers that require minitest/autorun must not run every test again when the adapter exits.
Minitest.class_variable_set(:@@installed_at_exit, true)
# Test files require their helpers from test and lib, as rake test and rails test let them.
%w[lib test].reverse_each { |dir| $LOAD_PATH.unshift(File.expand_path(dir)) if File.directory?(dir) }
# Plugins load as Minitest loads them: Minitest 5 loads every one it finds as it runs, and Minitest 6 leaves them to the
# project, where loading them all would change a run, as minitest/sprint does by adding to the load path.

# Collects the tests that ran in a batch, as the names of their class and test, with how long each took and whether it
# failed, and the seed that ordered them, and limits the test classes that a batch names single tests of to those tests.
module BoredCI
  class << self
    attr_accessor :results, :only, :seed
  end
  self.only = {}

  def self.minitest_plugin_init(options)
    # The seed that orders the tests of the batch, which a run with SEED repeats.
    self.seed = options[:seed]
    Minitest.reporter << Recorder.new
  end

  class Recorder < Minitest::AbstractReporter
    def record(result)
      BoredCI.results << [result.klass, result.name, result.time.to_f, !(result.passed? || result.skipped?)]
    end
  end

  module Only
    def runnable_methods
      names = BoredCI.only[name]
      names ? super & names : super
    end
  end
end
Minitest.register_plugin(BoredCI)
[Minitest::Runnable, Minitest::Test].each { |klass| klass.singleton_class.prepend(BoredCI::Only) }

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
  # The file or directory of each task, and the name of its test when it names one.
  wanted = tasks.to_h do |task|
    file, name = task.match(/\A(.+\.rb):([^:]+)\z/)&.captures unless File.exist?(task)
    [task, [file || task, name]]
  end
  files = wanted.transform_values do |(target, _)|
    path = File.expand_path(target)
    File.directory?(path) ? Dir.glob(File.join(path, '**', '*_test.rb')) : [path]
  end
  loaded = files.transform_values { |paths| paths.map { |path| load_file.call(path) } }
  every |= loaded.values.flatten(1).compact.flatten
  broken = loaded.select { |_, list| list.include?(nil) }.keys
  only = {}
  whole = []
  wanted.each do |task, (_, name)|
    next if broken.include?(task)

    classes_of_task = loaded[task].flatten
    if name.nil?
      whole.concat(classes_of_task.map(&:name))
    elsif classes_of_task.any? { |klass| klass.method_defined?(name) }
      classes_of_task.each { |klass| (only[klass.name] ||= []) << name }
    else
      # A test that does not exist would otherwise pass without running.
      warn "#{task} names a test that its file does not define."
      broken << task
    end
  end
  batch = loaded.values.flatten.compact
  Minitest::Runnable.runnables.replace(batch.uniq)
  BoredCI.results = []
  BoredCI.only = only.except(*whole)
  passed = Minitest.run(ARGV.dup)
  BoredCI.only = {}
  Minitest::Runnable.runnables.replace(every)
  # The results of the tests that each task holds: those of its classes, or the one test that it names.
  held = tasks.to_h do |task|
    names = broken.include?(task) ? [] : loaded[task].flatten.map(&:name)
    [task, BoredCI.results.select { |klass, test| names.include?(klass) && [nil, test].include?(wanted[task].last) }]
  end
  failed = tasks.select { |task| broken.include?(task) || held[task].any?(&:last) }
  # Errors outside tests, such as in a reporter, fail the whole batch.
  failed = tasks if !passed && failed.empty?
  seconds = held.transform_values { |results| results.sum { |result| result[2] }.round(3) }
  replies.puts JSON.generate({ failed: failed, seconds: seconds, seed: BoredCI.seed })
end
# The after_run hooks run once, when the worker is done, as minitest/autorun runs them, and one that fails fails the
# adapter, which fails the worker.
Minitest.class_variable_get(:@@after_run).reverse_each(&:call)
