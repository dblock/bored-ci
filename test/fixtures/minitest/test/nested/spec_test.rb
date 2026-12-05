# frozen_string_literal: true

require 'test_helper'

describe 'Nested' do
  it('passes') { _(1).must_equal 1 }
  it('fails unless filtered') { _(1).must_equal 2 }
end
