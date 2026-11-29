import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ROLES } from '../auth/auth.decorators.js';
import type { Role } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.module.js';

/**
 * For health data the role inside the access token is not enough: a deactivated
 * or demoted account must lose access now, not when its token expires.
 */
@Injectable()
export class LiveAccountGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const user = await this.prisma.user.findUnique({
      where: { id: req.user.id },
      select: { role: true, active: true, mustChangePassword: true },
    });
    if (!user?.active) throw new UnauthorizedException();
    // A temporary password is only good for choosing a new one.
    if (user.mustChangePassword) throw new ForbiddenException('Change your temporary password first');
    const roles = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES, [ctx.getHandler(), ctx.getClass()]);
    if (roles && !roles.includes(user.role)) throw new ForbiddenException();
    req.user.role = user.role;
    return true;
  }
}
