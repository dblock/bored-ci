# frozen_string_literal: true

# A suite hook that a spec file registers, which every batch with the file registers again.
RSpec.configuration.before(:suite) { Suite.log('late') }

describe 'Late' do
  it('has what the suite builds') { expect(Suite.registry).to eq %w[cop] }
end
