# frozen_string_literal: true

# A suite whose after(:suite) hook takes apart what its before(:suite) hook does not build again, and which logs when
# each of its suite hooks runs.
module Suite
  class << self
    attr_accessor :registry
  end
  self.registry = %w[cop]

  def self.log(line)
    File.write('hooks', "#{line}\n", mode: 'a')
  end
end

RSpec.configure do |config|
  config.before(:suite) do
    Suite.log('before')
    raise 'The suite does not start.' if File.exist?('fail-before')
  end

  config.after(:suite) do
    Suite.log('after')
    Suite.registry = []
    raise 'The suite does not end.' if File.exist?('fail-after')
  end
end
