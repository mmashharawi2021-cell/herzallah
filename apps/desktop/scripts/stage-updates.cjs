// Opt-in staging only. The installed app and regular builds keep their original feed.
const { build } = require('../package.json');
const [feed] = build.publish;
if (build.publish.length !== 1 || feed.provider !== 'github' ||
    feed.owner !== 'mmashharawi2021-cell' || !['herzallah', 'herzallah-releases'].includes(feed.repo)) {
  throw new Error('Unexpected update provider. Review staging before packaging.');
}
module.exports = {
  ...build,
  directories: { ...build.directories, output: 'out/update-staging' },
  publish: [{ ...feed, repo: 'herzallah-releases' }],
};
