# frozen_string_literal: true

# Runs RSpec for the serve input of the bored-ci worker: it loads RSpec once and then runs each batch of spec files in
# the same process, so batches skip loading the application. It reads each batch on standard input as a JSON array of
# tasks on a line and replies on file descriptor 3, first with ready, then for each batch with the tasks that failed,
# the seconds that the examples of each task took, and the seed that ordered them at random, if one did. Its
# arguments, such as --tag, go to every batch before the tasks.

require 'json'
require 'rspec/core'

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

# The examples of a batch that each of its tasks holds: a task that names example ids, such as spec/user_spec.rb[1:2],
# holds the examples with those ids and the ones in the groups with those ids, and a task that names a file, a
# directory, or a file with line numbers holds the examples of its files.
def examples_of_tasks(tasks, examples)
  located = examples.map do |example|
    [example, File.expand_path(example.metadata[:rerun_file_path]), example.id[/\[([\d:,]+)\]\z/, 1]]
  end
  tasks.to_h do |task|
    ids = task[/\[([\d:,]+)\]\z/, 1]&.split(',')
    path = File.expand_path(task.sub(/(:\d+)+\z|\[[\d:,]+\]\z/, ''))
    held = located.select do |_, file, id|
      next file == path || file.start_with?("#{path}/") if ids.nil?

      file == path && ids.any? { |wanted| id == wanted || id.to_s.start_with?("#{wanted}:") }
    end
    [task, held.map(&:first)]
  end
end

# Runs the suite hooks once for the worker, as rspec does for a whole suite, rather than for every batch, since an
# after(:suite) hook may take apart what nothing builds again: before(:suite) hooks run before the first batch after
# they are registered, and again for the next batch when they fail, and after(:suite) hooks run when the worker is done.
# A hook that a spec file registers is one hook, although every batch with the file loads it and registers it again.
module SuiteHooksOnce
  def with_suite_hooks
    return yield if dry_run?

    @suite_hooks_ran ||= {}
    RSpec.current_scope = :before_suite_hook if RSpec.respond_to?(:current_scope=)
    @before_suite_hooks.each do |hook|
      next if @suite_hooks_ran[hook.block.source_location || hook]

      run_suite_hooks('a `before(:suite)` hook', [hook])
      # A hook that fails stops the batch, and the hooks after it wait for it.
      break if RSpec.world.wants_to_quit

      @suite_hooks_ran[hook.block.source_location || hook] = true
    end
    yield
  end

  # Runs the after(:suite) hooks, when a batch ran, and returns whether none of them failed.
  def finish_suite_hooks
    return true if @suite_hooks_ran.nil?

    RSpec.world.non_example_failure = false
    RSpec.current_scope = :after_suite_hook if RSpec.respond_to?(:current_scope=)
    run_suite_hooks('an `after(:suite)` hook', @after_suite_hooks.uniq { |hook| hook.block.source_location || hook })
    !RSpec.world.non_example_failure
  end
end
RSpec.configuration.singleton_class.prepend(SuiteHooksOnce)

replies.puts 'ready'
$stdin.each_line do |line|
  tasks = JSON.parse(line)
  # Forget the examples and errors of the batch before, such as a spec file that did not load.
  RSpec.clear_examples
  RSpec.world.wants_to_quit = false
  RSpec.world.rspec_is_quitting = false
  RSpec.world.non_example_failure = false
  status = RSpec::Core::Runner.run(ARGV + tasks, $stderr, $stdout)
  held = examples_of_tasks(tasks, RSpec.world.all_examples)
  failed = tasks.select { |task| held[task].any? { |example| example.execution_result.status == :failed } }
  # Errors outside examples, such as a spec file that does not load, fail the whole batch.
  failed = tasks if status != 0 && failed.empty?
  seconds = held.transform_values { |examples| examples.sum { |example| example.execution_result.run_time.to_f }.round(3) }
  reply = { failed: failed, seconds: seconds }
  # The seed orders the examples at random, which a run with --seed repeats.
  reply[:seed] = RSpec.configuration.seed if RSpec.configuration.seed_used?
  replies.puts JSON.generate(reply)
end
# No batch is left to fail for an after(:suite) hook that fails, so the adapter does, which fails the worker.
exit 1 unless RSpec.configuration.finish_suite_hooks
