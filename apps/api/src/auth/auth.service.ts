// src/auth/auth.service.ts
import { Injectable, UnauthorizedException, BadRequestException, ConflictException, ForbiddenException, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import { randomInt, randomBytes, createHash, createHmac } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { MailService } from '../mail/mail.service';
import { LoginDto, AuthResponseDto, TokenPayloadDto, RegisterDto, VerifyEmailDto, ResendVerificationDto, ForgotPasswordDto, ResetPasswordDto } from './dto/auth.dto';

@Injectable()
export class AuthService {
  private readonly logger = new Logger('AuthService');

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private mailService: MailService,
  ) {}

  /**
   * Validate user credentials
   */
  async validateUser(email: string, password: string) {
    if (process.env.NODE_ENV !== "production") this.logger.debug(`[validateUser] Validating user: ${email}`);

    const user = await this.prisma.user.findUnique({
      where: { email: email.toLowerCase() },
      include: {
        faculty: true,
      },
    });

    if (!user) {
      if (process.env.NODE_ENV !== "production") this.logger.warn(`[validateUser] User not found: ${email}`);
      return null;
    }

    if (process.env.NODE_ENV !== "production") this.logger.debug(`[validateUser] User found: ${user.id} (${user.name}), isActive=${user.isActive}`);

    if (Buffer.byteLength(password, "utf8") > 72) return null;
    const isPasswordValid = await bcrypt.compare(password, user.password);

    if (!isPasswordValid) {
      if (process.env.NODE_ENV !== "production") this.logger.warn(`[validateUser] Invalid password for user: ${email}`);
      return null;
    }

    if (process.env.NODE_ENV !== "production") this.logger.debug(`[validateUser] Password valid for user: ${email}`);

    // Check if user is active
    if (!user.isActive) {
      if (process.env.NODE_ENV !== "production") this.logger.warn(`[validateUser] User account deactivated: ${email}`);
      throw new BadRequestException('Your account has been deactivated. Please contact the administrator.');
    }

    // Check if email is verified
    if (!user.emailVerifiedAt) {
      if (process.env.NODE_ENV !== "production") this.logger.warn(`[validateUser] Email not verified: ${email}`);
      throw new BadRequestException('Please verify your email address before logging in.');
    }

    // Update last login
    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLogin: new Date() },
    });

    if (process.env.NODE_ENV !== "production") this.logger.log(`[validateUser] ✅ User validated successfully: ${email}`);

    // Remove password from response
    const { password: _, passwordResetToken, passwordResetExpiry, emailVerificationToken, emailVerificationExpiry, ...result } = user;
    return result;
  }

  /**
   * Login user and return JWT token
   */
  async login(loginDto: LoginDto): Promise<AuthResponseDto> {
    const { email, password } = loginDto;

    if (process.env.NODE_ENV !== "production") this.logger.log(`[login] 🔐 Login attempt: ${email}`);

    const user = await this.validateUser(email, password);

    if (!user) {
      if (process.env.NODE_ENV !== "production") this.logger.warn(`[login] ❌ Login failed: Invalid credentials for ${email}`);
      throw new UnauthorizedException('Invalid email or password');
    }

    if (process.env.NODE_ENV !== "production") this.logger.debug(`[login] User validation passed: ${user.id}`);

    // Create JWT payload
    const payload: TokenPayloadDto = {
      sub: user.id,
      sessionVersion: user.sessionVersion,
      email: user.email,
      role: user.role,
    };

    // Generate token
    const accessToken = this.jwtService.sign(payload);
    if (process.env.NODE_ENV !== "production") this.logger.debug(`[login] JWT token generated for user: ${user.id}`);

    return {
      accessToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        facultyId: user.facultyId,
        facultyName: user.faculty?.name || null,
        studentId: user.studentId,
        staffId: user.staffId,
        interests: user.interests,
        avatarUrl: user.avatarUrl,
      },
    };
  }

  /**
   * Verify JWT token
   */
  async verifyToken(token: string): Promise<TokenPayloadDto> {
    try {
      const payload = this.jwtService.verify(token);
      return payload;
    } catch (error) {
      throw new UnauthorizedException('Invalid or expired token');
    }
  }

  /**
   * Get user by ID (for JWT strategy)
   */
  async getUserById(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        faculty: true,
      },
    });

    if (!user || !user.isActive) {
      return null;
    }

    const { password: _, passwordResetToken, passwordResetExpiry, emailVerificationToken, emailVerificationExpiry, ...result } = user;
    return result;
  }

  /**
   * Generate a 6-digit verification code
   */
  private hashCode(code: string): string {
    return createHmac("sha256", this.configService.getOrThrow<string>("JWT_SECRET")).update(code).digest("hex");
  }

  async revokeSessions(userId: string) {
    await this.prisma.user.update({ where: { id: userId }, data: { sessionVersion: { increment: 1 } } });
  }

  private generateVerificationCode(): string {
    return String(randomInt(100000, 999999));
  }

  /**
   * Register a new user with email/password
   */
  async register(dto: RegisterDto) {
    if (process.env.NODE_ENV === "production") throw new ForbiddenException("Contact the library to obtain an account.");
    const existing = await this.prisma.user.findUnique({
      where: { email: dto.email.toLowerCase() },
    });

    if (existing) {
      throw new ConflictException('An account with this email already exists');
    }

    if (Buffer.byteLength(dto.password, "utf8") > 72) throw new BadRequestException("Password must be at most 72 UTF-8 bytes");
    const hashedPassword = await bcrypt.hash(dto.password, 12);
    const verificationCode = this.generateVerificationCode();
    const verificationExpiry = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

    let user;
    try {
      user = await this.prisma.user.create({
        data: {
          email: dto.email.toLowerCase(),
          password: hashedPassword,
          name: dto.name,
          studentId: dto.studentId || undefined,
          authProvider: 'LOCAL',
          emailVerificationToken: this.hashCode(verificationCode),
          emailVerificationExpiry: verificationExpiry,
        },
      });
    } catch (error: any) {
      if (error.code === 'P2002') {
        throw new ConflictException('An account with this email already exists');
      }
      throw error;
    }

    let emailSent = true;
    try {
      await this.mailService.sendVerificationEmail(user.email, verificationCode);
    } catch {
      emailSent = false;
    }

    const isDev = process.env.NODE_ENV === 'development';
    const message = emailSent
      ? 'Registration successful. Please check your email for the verification code.'
      : isDev
        ? `Account created but email delivery failed. Dev code: ${verificationCode}`
        : 'Account created but the verification email could not be sent. Please use "Resend Code" on the next page.';

    return {
      message,
      email: user.email,
      emailSent,
    };
  }

  /**
   * Verify email with 6-digit code
   */
  async verifyEmail(dto: VerifyEmailDto) {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email.toLowerCase() },
    });

    if (!user) {
      throw new BadRequestException('No account found with this email');
    }

    if (user.emailVerifiedAt) {
      return { message: 'Email is already verified' };
    }

    if (
      user.emailVerificationToken !== this.hashCode(dto.code) ||
      !user.emailVerificationExpiry ||
      user.emailVerificationExpiry < new Date()
    ) {
      throw new BadRequestException('Invalid or expired verification code');
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        emailVerifiedAt: new Date(),
        emailVerificationToken: null,
        emailVerificationExpiry: null,
      },
    });

    return { message: 'Email verified successfully. You can now log in.' };
  }

  /**
   * Resend verification code
   */
  async resendVerification(dto: ResendVerificationDto) {
    const genericMessage = 'If an account exists with this email, a new verification code has been sent.';

    const user = await this.prisma.user.findUnique({
      where: { email: dto.email.toLowerCase() },
    });

    // Don't reveal whether email exists or is already verified
    if (!user || user.emailVerifiedAt) {
      return { message: genericMessage };
    }

    // Rate limit: code expiry is 15min from send time, so sentAt = expiry - 15min
    if (user.emailVerificationExpiry) {
      const sentAt = user.emailVerificationExpiry.getTime() - 15 * 60 * 1000;
      if (Date.now() - sentAt < 60 * 1000) {
        throw new BadRequestException('Please wait at least 60 seconds before requesting a new code');
      }
    }

    const verificationCode = this.generateVerificationCode();
    const verificationExpiry = new Date(Date.now() + 15 * 60 * 1000);

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        emailVerificationToken: this.hashCode(verificationCode),
        emailVerificationExpiry: verificationExpiry,
      },
    });

    await this.mailService.sendVerificationEmail(user.email, verificationCode);

    return { message: genericMessage };
  }

  /**
   * Find or create a user from Google OAuth profile
   */
  async findOrCreateGoogleUser(email: string, name: string, avatarUrl: string | null) {
    const normalizedEmail = email.toLowerCase();

    let user = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
      include: { faculty: true },
    });

    if (user) {
      // Link existing LOCAL account to Google if not already
      if (user.authProvider === 'LOCAL') {
        user = await this.prisma.user.update({
          where: { id: user.id },
          data: {
            authProvider: 'GOOGLE',
            emailVerifiedAt: user.emailVerifiedAt || new Date(),
            emailVerificationToken: null,
            emailVerificationExpiry: null,
            avatarUrl: user.avatarUrl || avatarUrl,
          },
          include: { faculty: true },
        });
      }

      // Update last login
      await this.prisma.user.update({
        where: { id: user.id },
        data: { lastLogin: new Date() },
      });
    } else {
      // Create new Google user
      const placeholderPassword = await bcrypt.hash(randomBytes(32).toString('hex'), 10);

      user = await this.prisma.user.create({
        data: {
          email: normalizedEmail,
          password: placeholderPassword,
          name,
          authProvider: 'GOOGLE',
          emailVerifiedAt: new Date(),
          avatarUrl,
        },
        include: { faculty: true },
      });
    }

    if (!user.isActive) {
      throw new BadRequestException('Your account has been deactivated. Please contact the administrator.');
    }

    const { password: _, passwordResetToken, passwordResetExpiry, emailVerificationToken, emailVerificationExpiry, ...result } = user;
    return result;
  }

  /**
   * Generate JWT token and return auth response for a user (used by Google OAuth callback)
   */
  generateTokenForUser(user: any): AuthResponseDto {
    const payload: TokenPayloadDto = {
      sub: user.id,
      sessionVersion: user.sessionVersion,
      email: user.email,
      role: user.role,
    };

    const accessToken = this.jwtService.sign(payload);

    return {
      accessToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        facultyId: user.facultyId,
        facultyName: user.faculty?.name || null,
        studentId: user.studentId,
        staffId: user.staffId,
        interests: user.interests,
        avatarUrl: user.avatarUrl,
      },
    };
  }

  /**
   * Request password reset — always returns generic message
   */
  async forgotPassword(dto: ForgotPasswordDto) {
    const genericMessage = 'If an account exists with this email, a password reset link has been sent.';
    if (!this.mailService.isConfigured()) return { message: genericMessage };

    const user = await this.prisma.user.findUnique({
      where: { email: dto.email.toLowerCase() },
    });

    if (!user || !user.emailVerifiedAt || user.authProvider !== 'LOCAL') {
      return { message: genericMessage };
    }

    // Rate limit: don't regenerate if token was sent less than 60s ago
    if (user.passwordResetExpiry) {
      const sentAt = user.passwordResetExpiry.getTime() - 60 * 60 * 1000;
      if (Date.now() - sentAt < 60 * 1000) {
        return { message: genericMessage };
      }
    }

    const resetToken = randomBytes(32).toString('hex');
    const resetExpiry = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        passwordResetToken: createHash("sha256").update(resetToken).digest("hex"),
        passwordResetExpiry: resetExpiry,
      },
    });

    await this.mailService.sendPasswordResetEmail(user.email, resetToken).catch(() => undefined);

    return { message: genericMessage };
  }

  /**
   * Reset password with token
   */
  async resetPassword(dto: ResetPasswordDto) {
    const user = await this.prisma.user.findFirst({
      where: {
        passwordResetToken: createHash("sha256").update(dto.token).digest("hex"),
        passwordResetExpiry: { gt: new Date() },
      },
    });

    if (!user) {
      throw new BadRequestException('Invalid or expired reset token');
    }

    if (Buffer.byteLength(dto.password, "utf8") > 72) throw new BadRequestException("Password must be at most 72 UTF-8 bytes");
    const hashedPassword = await bcrypt.hash(dto.password, 12);

    const reset = await this.prisma.user.updateMany({
      where: { id: user.id, passwordResetToken: user.passwordResetToken, passwordResetExpiry: { gt: new Date() } },
      data: {
        sessionVersion: { increment: 1 },
        password: hashedPassword,
        passwordResetToken: null,
        passwordResetExpiry: null,
      },
    });

    if (reset.count !== 1) throw new BadRequestException('Invalid or expired reset token');
    return { message: 'Password reset successfully. You can now log in with your new password.' };
  }

  /**
   * Change password for an authenticated user
   */
  async changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, password: true, authProvider: true },
    });

    if (!user) {
      throw new BadRequestException('User not found');
    }

    if (user.authProvider !== 'LOCAL') {
      throw new BadRequestException('Password change is not available for OAuth accounts');
    }

    const isCurrentPasswordValid = await bcrypt.compare(currentPassword, user.password);
    if (!isCurrentPasswordValid) {
      throw new BadRequestException('Current password is incorrect');
    }

    if (currentPassword === newPassword) {
      throw new BadRequestException('New password must be different from current password');
    }

    if (Buffer.byteLength(newPassword, "utf8") > 72) throw new BadRequestException("Password must be at most 72 UTF-8 bytes");
    const hashed = await bcrypt.hash(newPassword, 12);
    await this.prisma.user.update({
      where: { id: userId },
      data: { password: hashed, sessionVersion: { increment: 1 }, passwordResetToken: null, passwordResetExpiry: null },
    });
  }

  /**
   * Get current user profile
   */
  async getProfile(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        faculty: {
          include: {
            defaultBranch: true,
          },
        },
      },
    });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    // Get borrow policy for user's role
    const borrowPolicy = await this.prisma.borrowPolicy.findUnique({
      where: { role: user.role },
    });

    // Get current borrows count
    const activeBorrowsCount = await this.prisma.borrow.count({
      where: {
        userId: user.id,
        status: { in: ['ACTIVE', 'OVERDUE'] },
      },
    });

    const { password: _, passwordResetToken, passwordResetExpiry, emailVerificationToken, emailVerificationExpiry, sessionVersion, ...userWithoutPassword } = user;

    return {
      ...userWithoutPassword,
      borrowPolicy,
      activeBorrowsCount,
      remainingBorrows: borrowPolicy 
        ? borrowPolicy.maxActiveBorrows - activeBorrowsCount 
        : 0,
    };
  }
}
