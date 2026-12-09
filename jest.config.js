module.exports = {
    testEnvironment: 'node',
    collectCoverage: true,
    coverageDirectory: 'coverage',
    preset: 'ts-jest',
    testMatch: ['**/*.spec.ts'],
    // client/ is a separate package with its own dependencies and test setup
    testPathIgnorePatterns: ['/node_modules/', '<rootDir>/client/'],
}
