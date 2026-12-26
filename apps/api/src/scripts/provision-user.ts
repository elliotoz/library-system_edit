import { PrismaClient, Role } from '@prisma/client';
import * as bcrypt from 'bcryptjs';

async function run() {
  const email = process.env.PROVISION_EMAIL?.trim().toLowerCase();
  const name = process.env.PROVISION_NAME?.trim();
  const role = process.env.PROVISION_ROLE as Role;
  const password = process.env.PROVISION_PASSWORD;
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !name ||
      !Object.values(Role).includes(role) || !password ||
      password.length < 16 || Buffer.byteLength(password, 'utf8') > 72) {
    throw new Error('Set verified PROVISION_EMAIL, PROVISION_NAME, PROVISION_ROLE and a unique 16–72 byte PROVISION_PASSWORD');
  }
  const db = new PrismaClient();
  try {
    const user = await db.user.create({ data: {
      email, name, role, password: await bcrypt.hash(password, 12), emailVerifiedAt: new Date(),
      studentId: process.env.PROVISION_STUDENT_ID || null,
      staffId: process.env.PROVISION_STAFF_ID || null,
      facultyId: process.env.PROVISION_FACULTY_ID || null,
      courses: (process.env.PROVISION_COURSES || '').split(',').map(s => s.trim()).filter(Boolean),
    }, select: { id: true, role: true } });
    console.log('Account provisioned', user.id, user.role);
  } finally {
    await db.$disconnect();
  }
}

run().catch(() => { console.error('Account provisioning failed; check input and database access.'); process.exitCode = 1; });
