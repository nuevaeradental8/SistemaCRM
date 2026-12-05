// 16.1: el primer admin se crea por consola, nunca desde la web.  Uso: pnpm api create-admin
import { emailSchema, passwordSchema } from '@ned/shared';
import { createInterface } from 'node:readline';
import { assertStrongPassword, hashSecret } from '../modules/auth/password';
import { auditModel } from '../modules/audit/audit.service';
import { connect, run } from './db';

function ask(question: string, hidden = false): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) {
    // No muestra lo que se escribe.
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
      if (s.includes(question)) process.stdout.write(s);
    };
  }
  return new Promise((resolve) =>
    rl.question(question, (a) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(a.trim());
    }),
  );
}

void run(async () => {
  const name = await ask('Nombre: ');
  if (!name) throw new Error('El nombre es obligatorio');
  const email = emailSchema.parse(await ask('Email: '));
  const password = await ask('Contraseña (mínimo 10 caracteres): ', true);
  const parsed = passwordSchema.safeParse(password);
  if (!parsed.success) throw new Error(parsed.error.issues[0]!.message);
  assertStrongPassword(password, [email.split('@')[0]!, name]);
  // eslint-disable-next-line security/detect-possible-timing-attacks -- confirmación local en consola
  if ((await ask('Repetila: ', true)) !== password) throw new Error('Las contraseñas no coinciden');

  const conn = await connect(process.env.MONGODB_URI);
  const Users = conn.model('User');
  if (await Users.exists({ email })) throw new Error('Ya existe un usuario con ese email');
  const u = await Users.create({ name, email, role: 'admin', passwordHash: await hashSecret(password), passwordChangedAt: new Date() });
  await auditModel(conn).create({ action: 'user.create_admin_cli', entity: 'user', entityId: String(u._id), after: { email } });
  console.log(`✓ Admin creado: ${name} <${email}>`);
  await conn.close();
});
