# frozen_string_literal: true

# Each demo spec takes a few seconds, like a slow integration test, so spreading them over workers pays off.
module Slow
  def work(seconds)
    sleep seconds
  end
end

RSpec.configure do |config|
  config.include Slow
end
