# frozen_string_literal: true

describe 'Second' do
  it('still has what the suite builds') { expect(Suite.registry).to eq %w[cop] }
end
