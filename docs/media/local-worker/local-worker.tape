# Types in two terminals that screen shows one above the other. Hide stops the recording while the terminals go on.
Output local-worker.gif
Set Shell bash
Set FontSize 14
Set Width 1300
Set Height 900
Set Padding 12
Set TypingSpeed 40ms
Set Theme "Dracula"

Hide
Type "cd $BORED_CI_ROOT && source docs/media/local-worker/env.sh && screen -c $BORED_CI_ROOT/docs/media/local-worker/screenrc" Enter
Sleep 2s
Show

Type "# The laptop waits for a pull request of mine to help." Enter
Type "bored-ci work dblock/bored-ci" Enter
Sleep 4s

Ctrl+A
Tab
Type "# In another terminal: change a test and open a pull request." Enter
Type "git switch -q -c dblock/local-worker-demo-edit" Enter
Type "echo '// Takes the cart total.' >> demo/local-worker/test/cart.test.js" Enter
Type 'git commit -q -a -m "Described the cart test."' Enter
Type "git push -q -u origin HEAD 2>/dev/null" Enter
Type 'gh pr create --base dblock/local-worker-demo --fill --body "A throwaway pull request of the demo recording. Written by an AI (Claude) acting on behalf of @dblock."' Enter
Sleep 5s
Type "gh run list -R dblock/bored-ci --workflow demo-local-worker.yml -L 1" Enter
Sleep 4s

Ctrl+A
Tab
Hide
Sleep 22s
Show
Sleep 3s
Type "y" Enter
Sleep 10s
Hide
Sleep 15s
Show
Sleep 15s
Hide
Sleep 14s
Show
Sleep 12s
Hide
Sleep 8s
Ctrl+A
Tab
Type "export RUN_URL=$(run_url)" Enter
Sleep 4s
Show
Type "# The run is done. The report lists the laptop's worker." Enter
Type "bored-ci status $RUN_URL" Enter
Sleep 8s
