# frozen_string_literal: true

require 'minitest/autorun'

# Counts how many times the helper loaded, to show that batches share one process.
File.write('loads', (File.exist?('loads') ? File.read('loads').to_i : 0) + 1)

# Logs when the hook runs, to show that it runs once, when the worker is done.
Minitest.after_run do
  File.write('after', "after\n", mode: 'a')
  raise 'The run does not end.' if File.exist?('fail-after')
end
