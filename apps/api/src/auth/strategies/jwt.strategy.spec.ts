import { JwtStrategy } from './jwt.strategy';
import { UnauthorizedException } from '@nestjs/common';

describe('JWT session revocation', () => {
  const user = { id: 'u1', emailVerifiedAt: new Date(), sessionVersion: 2 };
  const make = (result: any) => new JwtStrategy({ get: () => 'test-secret-for-unit-test-only' } as any, { getUserById: jest.fn().mockResolvedValue(result) } as any);
  const payload = { sub: 'u1', email: 'u@example.test', role: 'STUDENT', sessionVersion: 2 };
  it('accepts the current verified session', async () => {
    await expect(make(user).validate(payload)).resolves.toEqual(user);
  });
  it('rejects revoked sessions', async () => {
    await expect(make(user).validate({ ...payload, sessionVersion: 1 })).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it('rejects old tokens lacking a session version', async () => {
    await expect(make(user).validate({ ...payload, sessionVersion: undefined } as any)).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it('rejects unverified or missing users', async () => {
    await expect(make({ ...user, emailVerifiedAt: null }).validate(payload)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(make(null).validate(payload)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
