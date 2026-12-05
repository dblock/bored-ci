package fail

import "testing"

func TestFails(t *testing.T) {
	t.Fatal("This test fails.")
}
