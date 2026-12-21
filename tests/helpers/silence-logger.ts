import { logger } from '../../src/shared/utils/logger';

/** Turns the logger off for a test file; 500 tests log on purpose. */
export function silenceLogger(): void {
  beforeAll(() => {
    logger.silent = true;
  });
  afterAll(() => {
    logger.silent = false;
  });
}
