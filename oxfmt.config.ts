import base from 'basalt-config/oxfmt.json' with { type: 'json' }

export default {
  ...base,
  // Width 120 stays a named exception to the base's 100 (plan "Uniformity" row): the repo was formatted at 120 before the base.
  printWidth: 120,
  // Keys the repo had set before the base; the rest of its format keys are the base's.
  tabWidth: 2,
  useTabs: false,
  arrowParens: 'always',
  bracketSpacing: true,
  sortPackageJson: false,
  // Generated or prose-heavy trees the formatter never touches (docs and spikes carry their own style).
  ignorePatterns: ['**/*.md', 'docs/**', 'agents/**', 'scripts/**', '.claude/**', 'bun.lock', 'node_modules/**'],
}
