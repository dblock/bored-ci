// The tests name artifacts and cache keys after the first attempt of a run, whichever run and attempt of CI runs them:
// a re-run of a job sets GITHUB_RUN_ATTEMPT to 2 or more.
delete process.env.GITHUB_RUN_ID;
delete process.env.GITHUB_RUN_ATTEMPT;
