# frozen_string_literal: true

# Runs RSpec for the serve input of the bored-ci worker: it loads RSpec once and then runs each batch of spec files in
# the same process, so batches skip loading the application. It reads each batch on standard input as a JSON array of
# tasks on a line and replies on file descriptor 3, first with ready, then with a JSON array of the tasks that failed in
# each batch. Its arguments, such as --tag, go to every batch before the tasks.

require 'json'
require 'rspec/core'

begin
  replies = IO.new(3, 'w')
rescue Errno::EBADF, ArgumentError
  # Ruby keeps file descriptor 3 for itself when the worker did not open it.
  abort 'Run this adapter with the serve input of the bored-ci worker, which reads its replies on file descriptor 3.'
end
replies.sync = true

# The tasks of a batch that hold the given failed examples: a task that names example ids, such as
# spec/user_spec.rb[1:2], holds the examples with those ids and the ones in the groups with those ids, and a task that
# names a file, a directory, or a file with line numbers holds the examples of its files.
def failed_tasks(tasks, examples)
  failed = examples.map { |example| [File.expand_path(example.metadata[:rerun_file_path]), example.id[/\[([\d:,]+)\]\z/, 1]] }
  tasks.select do |task|
    ids = task[/\[([\d:,]+)\]\z/, 1]&.split(',')
    path = File.expand_path(task.sub(/(:\d+)+\z|\[[\d:,]+\]\z/, ''))
    failed.any? do |file, id|
      next file == path || file.start_with?("#{path}/") if ids.nil?

      file == path && ids.any? { |wanted| id == wanted || id.to_s.start_with?("#{wanted}:") }
    end
  end
end

replies.puts 'ready'
$stdin.each_line do |line|
  tasks = JSON.parse(line)
  # Forget the examples and errors of the batch before, such as a spec file that did not load.
  RSpec.clear_examples
  RSpec.world.wants_to_quit = false
  RSpec.world.rspec_is_quitting = false
  RSpec.world.non_example_failure = false
  status = RSpec::Core::Runner.run(ARGV + tasks, $stderr, $stdout)
  failed = failed_tasks(tasks, RSpec.world.all_examples.select { |example| example.execution_result.status == :failed })
  # Errors outside examples, such as a spec file that does not load, fail the whole batch.
  failed = tasks if status != 0 && failed.empty?
  replies.puts JSON.generate(failed)
end
