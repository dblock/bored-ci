# frozen_string_literal: true

require 'test_helper'

class FailTest < Minitest::Test
  def test_passes
    assert_equal 1, 1
  end

  def test_fails
    assert_equal 1, 2
  end
end
