/** @type {import('jest').Config} */
const tsJest = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.json' }] },
};

export default {
  projects: [
    { ...tsJest, displayName: 'unit', testMatch: ['<rootDir>/tests/unit/**/*.test.ts'] },
    {
      ...tsJest,
      displayName: 'integration',
      testMatch: ['<rootDir>/tests/integration/**/*.test.ts'],
    },
    { ...tsJest, displayName: 'e2e', testMatch: ['<rootDir>/tests/e2e/**/*.test.ts'] },
  ],
  collectCoverageFrom: ['src/**/*.ts', '!src/server.ts', '!src/database/migrate.ts'],
  coverageThreshold: {
    global: { lines: 75 },
    './src/shared/middleware/': { lines: 85 },
  },
};
