import { Injectable, ForbiddenException, ExecutionContext } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

@Injectable()
export class GoogleAuthGuard extends AuthGuard('google') {
  canActivate(context: ExecutionContext) {
    if (process.env.NODE_ENV === 'production' || process.env.ENABLE_GOOGLE_OAUTH !== 'true') {
      throw new ForbiddenException('Google sign-in is unavailable');
    }
    return super.canActivate(context);
  }
}
