# frozen_string_literal: true

# Counts how many times RSpec loaded, to show that batches share one process.
File.write('loads', (File.exist?('loads') ? File.read('loads').to_i : 0) + 1)
