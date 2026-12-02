import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { DeleteTenantDto } from '../delete-tenant.dto';

const errorsFor = async (body: unknown) =>
  validate(plainToInstance(DeleteTenantDto, body as object));

describe('DeleteTenantDto', () => {
  it('acepta el nombre del negocio', async () => {
    expect(await errorsFor({ confirmation_name: 'Esencia & Grano' })).toHaveLength(0);
  });

  it.each([
    ['ausente', {}],
    ['vacío', { confirmation_name: '' }],
    ['null', { confirmation_name: null }],
    ['número', { confirmation_name: 8 }],
    ['booleano', { confirmation_name: true }],
    ['demasiado largo', { confirmation_name: 'x'.repeat(501) }],
  ])('rechaza confirmation_name %s', async (_label, body) => {
    const errors = await errorsFor(body);
    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('confirmation_name');
  });
});
