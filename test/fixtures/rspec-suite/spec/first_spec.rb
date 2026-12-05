# frozen_string_literal: true

describe 'First' do
  it('has what the suite builds') { expect(Suite.registry).to eq %w[cop] }
end
