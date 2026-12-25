import { Controller, Get, NotFoundException, Param, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { buildMaterialAccessWhere } from '../materials/material-access.util';
import { StorageService } from './storage.service';

@Controller('uploads')
@UseGuards(JwtAuthGuard)
export class UploadsController {
  constructor(private readonly prisma: PrismaService, private readonly storage: StorageService) {}

  @Get(':folder/:name')
  async read(@Param('folder') folder: string, @Param('name') name: string,
    @CurrentUser() user: { id: string; role: Role; faculty?: { code: string }; courses?: string[] },
    @Res() res: Response) {
    if (!['avatars', 'materials', 'pdfs'].includes(folder) || !/^[a-zA-Z0-9_-]{1,150}\.[a-zA-Z0-9]{1,8}$/.test(name)) {
      throw new NotFoundException();
    }
    const url = '/uploads/' + folder + '/' + name;
    let allowed = false;
    if (folder === 'materials') {
      const material = await this.prisma.material.findFirst({
        where: { fileUrl: url, AND: [
          buildMaterialAccessWhere({ userId: user.id, role: user.role, facultyCode: user.faculty?.code ?? null, courseCodes: user.courses ?? [] }),
          ...(user.role === Role.ADMIN ? [] : [{ OR: [{ uploadedById: user.id }, { isApproved: true, isPublished: true }] }]),
        ] }, select: { id: true },
      });
      allowed = !!material;
    } else if (folder === 'pdfs') {
      allowed = !!await this.prisma.book.findFirst({ where: { isActive: true, OR: [{ pdfUrl: url }, { ebookUrl: url }] }, select: { id: true } });
    } else {
      allowed = /\.(png|jpe?g|webp)$/i.test(name) && !!await this.prisma.user.findFirst({ where: { avatarUrl: url, isActive: true }, select: { id: true } });
    }
    if (!allowed) throw new NotFoundException();
    let bytes: Buffer;
    try { bytes = await this.storage.getFileBuffer(url); } catch { throw new NotFoundException(); }
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    if (folder === 'avatars') {
      const png = bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
      const jpeg = bytes.subarray(0, 3).equals(Buffer.from([255,216,255]));
      const webp = bytes.subarray(0,4).toString() === 'RIFF' && bytes.subarray(8,12).toString() === 'WEBP';
      if (!png && !jpeg && !webp) throw new NotFoundException();
      res.type(png ? 'image/png' : jpeg ? 'image/jpeg' : 'image/webp');
    } else if (name.toLowerCase().endsWith('.pdf') && bytes.subarray(0,5).toString() === '%PDF-') {
      res.type('application/pdf');
    } else {
      res.attachment(name).type('application/octet-stream');
    }
    res.send(bytes);
  }
}
