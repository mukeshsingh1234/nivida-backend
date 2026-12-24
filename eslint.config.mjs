// ESLint flat config.
// The boundaries rules below enforce the layer and module rules from CLAUDE.md and
// backend-lld.md Section 3. Do not disable them in a file to make an import work.
import boundaries from 'eslint-plugin-boundaries';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

const LAYERS = ['router', 'middleware', 'service', 'repository', 'schemas', 'index'];
const sameModule = { captured: { module: '{{ from.element.captured.module }}' } };

/** Folders: every file in src/ belongs to one element. */
const elements = [
  { type: 'config', pattern: 'src/config' },
  { type: 'database', pattern: 'src/database' },
  { type: 'types', pattern: 'src/types' },
  { type: 'shared-utils', pattern: 'src/shared/utils' },
  { type: 'shared-middleware', pattern: 'src/shared/middleware' },
  { type: 'shared-infra', pattern: 'src/shared/{queue,ai,storage,metrics,email,http}' },
  { type: 'module', pattern: 'src/modules/*', capture: ['module'] },
  { type: 'app', pattern: 'src' },
].map((element) => ({ ...element, partialMatch: false }));

/** Files: the layer of a file inside a module comes from its name. */
const files = [
  ...LAYERS.filter((layer) => layer !== 'index').map((layer) => ({
    pattern: `src/modules/*/*.${layer}.ts`,
    category: layer,
  })),
  { pattern: 'src/modules/*/index.ts', category: 'index' },
  // plugins/, stages/, channels/, metrics.ts, tender-status.ts and other helpers of a module
  { pattern: 'src/modules/*/**', category: 'internal' },
];

/** A file of a module in a given layer ('internal' = a helper that is none of the layers). */
const layer = (name) =>
  name === 'internal'
    ? { categories: { anyOf: ['internal'], noneOf: LAYERS } }
    : { categories: { anyOf: [name] } };
const from = (name) => ({ element: { type: 'module' }, file: layer(name) });
const own = (...names) =>
  names.map((name) => ({ to: { element: { type: 'module', ...sameModule }, file: layer(name) } }));
const to = (...types) => ({ to: { element: { types } } });

const shared = ['shared-utils', 'shared-infra', 'types'];

/** Who may import whom (backend-lld.md Section 3). Anything not listed here is an error. */
const policies = [
  { from: { element: { type: 'config' } }, allow: to('config', 'types') },
  { from: { element: { type: 'types' } }, allow: to('types') },
  { from: { element: { type: 'shared-utils' } }, allow: to('shared-utils', 'types') },
  {
    from: { element: { type: 'database' } },
    allow: to('database', 'config', 'shared-utils', 'types'),
  },
  { from: { element: { type: 'shared-infra' } }, allow: to('database', 'config', ...shared) },
  { from: { element: { type: 'shared-middleware' } }, allow: to('shared-middleware', ...shared) },
  // router: routes only -> its own middleware, service and schemas, plus shared middleware
  {
    from: from('router'),
    allow: [to('shared-middleware', ...shared), ...own('middleware', 'service', 'schemas')],
  },
  // middleware: shared utils only (plus its own module's zod schemas)
  {
    from: from('middleware'),
    allow: [to('shared-utils', 'shared-middleware', 'types'), ...own('schemas')],
  },
  // service: own repository and helpers, shared code, transactions, other modules' index.ts only
  {
    from: from('service'),
    allow: [
      to('database', ...shared),
      ...own('repository', 'internal', 'schemas', 'service'),
      { to: { element: { type: 'module' }, file: layer('index') } },
    ],
  },
  // repository: the only place with SQL; database and shared only
  { from: from('repository'), allow: [to('database', ...shared), ...own('internal')] },
  { from: from('schemas'), allow: [to('shared-utils', 'types')] },
  { from: from('internal'), allow: [to(...shared), ...own('internal', 'schemas')] },
  // index.ts wires its own module (createXModule) and is its only public surface
  {
    from: from('index'),
    allow: [to('database', 'shared-middleware', ...shared), ...own(...LAYERS, 'internal')],
  },
  // app.ts / server.ts: everything shared, and modules only through their index.ts
  {
    from: { element: { type: 'app' } },
    allow: [
      to('app', 'config', 'database', 'shared-middleware', ...shared),
      { to: { element: { type: 'module' }, file: layer('index') } },
    ],
  },
];

export default tseslint.config(
  { ignores: ['dist/', 'coverage/', 'node_modules/'] },
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: [
            '*.mjs',
            'scripts/*.mjs',
            'tests/load/*.mjs',
            'src/modules/processor/stages/*.mjs',
          ],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/ban-ts-comment': ['error', { 'ts-ignore': 'allow-with-description' }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': 'error',
      'prefer-const': 'error',
      'no-restricted-syntax': [
        'error',
        { selector: 'ExportDefaultDeclaration', message: 'Use named exports only.' },
      ],
    },
  },
  {
    files: ['src/**/*.ts'],
    plugins: { boundaries },
    settings: {
      'boundaries/elements': elements,
      'boundaries/files': files,
      'boundaries/include': ['src/**/*.ts'],
      'import/resolver': { node: { extensions: ['.ts', '.js'] } },
    },
    rules: {
      'boundaries/dependencies': ['error', { default: 'disallow', checkInternals: true, policies }],
      'boundaries/no-unknown-files': 'error',
      // Only Queue (src/shared/queue/queue.ts) may be imported, never DbQueue directly
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/shared/queue/db-queue'],
              message: 'Use the Queue interface from src/shared/queue/queue.ts, not DbQueue.',
            },
          ],
        },
      ],
    },
  },
  {
    // The composition root is the only place allowed to construct DbQueue.
    files: ['src/app.ts', 'src/server.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },
  {
    // Supertest's res.body and Jest's expect.any() are typed any; tests read them all the time.
    files: ['tests/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
    },
  },
  {
    files: ['**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: { globals: { process: 'readonly', console: 'readonly' } },
  },
  {
    // Runs in k6, not in Node.js: k6 has its own globals and calls the default export.
    files: ['tests/load/api.mjs'],
    languageOptions: { globals: { __ENV: 'readonly', open: 'readonly' } },
    rules: { 'no-restricted-syntax': 'off' },
  },
  {
    files: ['eslint.config.mjs', 'jest.config.mjs'],
    rules: { 'no-restricted-syntax': 'off' },
  },
  prettier,
);
