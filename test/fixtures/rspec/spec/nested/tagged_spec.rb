# frozen_string_literal: true

describe 'Tagged' do
  it('passes') { expect(1).to eq 1 }
  it('fails unless skipped', :slow) { expect(1).to eq 2 }
end
