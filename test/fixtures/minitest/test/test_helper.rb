# frozen_string_literal: true

require 'minitest/autorun'

# Counts how many times the helper loaded, to show that batches share one process.
File.write('loads', (File.exist?('loads') ? File.read('loads').to_i : 0) + 1)
