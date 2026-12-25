import { PythonExecutionService } from './python-execution.service';

describe('PythonExecutionService', () => {
  const originalUrl = process.env.PYTHON_RUNNER_URL;

  const originalFlag = process.env.ENABLE_UNSAFE_PYTHON;
  const originalEnv = process.env.NODE_ENV;
  beforeEach(() => { process.env.ENABLE_UNSAFE_PYTHON = "true"; });
  afterEach(() => {
    if (originalFlag === undefined) delete process.env.ENABLE_UNSAFE_PYTHON; else process.env.ENABLE_UNSAFE_PYTHON = originalFlag;
    process.env.NODE_ENV = originalEnv;
    process.env.PYTHON_RUNNER_URL = originalUrl;
    jest.restoreAllMocks();
  });

  it('returns unavailable when runner URL is missing', async () => {
    delete process.env.PYTHON_RUNNER_URL;
    const service = new PythonExecutionService();

    const result = await service.execute('print(2 + 2)');

    expect(result.ok).toBe(false);
    expect(result.error).toBe('unavailable');
  });

  it('rejects oversized code before calling the runner', async () => {
    process.env.PYTHON_RUNNER_URL = 'http://runner:8000';
    const fetchSpy = jest.spyOn(global, 'fetch');
    const service = new PythonExecutionService();

    const result = await service.execute('x'.repeat(12001));

    expect(result.ok).toBe(false);
    expect(result.stderr).toContain('too large');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('disables the runner in production even if configured', async () => {
    process.env.NODE_ENV = 'production';
    process.env.PYTHON_RUNNER_URL = 'http://runner:8000';
    const spy = jest.spyOn(global, 'fetch');
    expect((await new PythonExecutionService().execute('print(1)')).ok).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it('normalizes runner success responses', async () => {
    process.env.PYTHON_RUNNER_URL = 'http://runner:8000';
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        stdout: '4\n',
        stderr: '',
        result: null,
        artifacts: [],
        executionMs: 10,
      }),
    } as Response);

    const service = new PythonExecutionService();
    const result = await service.execute('print(2 + 2)');

    expect(result.ok).toBe(true);
    expect(result.stdout).toBe('4\n');
  });
});
