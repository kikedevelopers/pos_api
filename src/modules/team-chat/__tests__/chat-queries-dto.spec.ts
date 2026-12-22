import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { SearchTeamMessagesQueryDto } from '../dto/team-chat.dto';

const errorsOf = async (q: unknown) => validate(plainToInstance(SearchTeamMessagesQueryDto, { q }));

describe('SearchTeamMessagesQueryDto', () => {
  it('acepta 2 a 100 caracteres y recorta los espacios', async () => {
    const dto = plainToInstance(SearchTeamMessagesQueryDto, { q: '  café  ' });
    expect(dto.q).toBe('café');
    expect(await validate(dto)).toEqual([]);
    expect(await errorsOf('a'.repeat(100))).toEqual([]);
  });

  it.each([undefined, '', ' a ', 'a'.repeat(101), 12, ['ab', 'cd']])('rechaza %p', async (q) => {
    expect(await errorsOf(q)).not.toEqual([]);
  });
});
