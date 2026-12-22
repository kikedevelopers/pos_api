import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { SearchTeamMessagesQueryDto, SendTeamMessageDto } from '../dto/team-chat.dto';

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

describe('SendTeamMessageDto.thread_root_id', () => {
  const errorsFor = async (thread_root_id: unknown): Promise<string[]> => {
    const dto = plainToInstance(SendTeamMessageDto, {
      body: 'hola',
      client_message_id: 'abcdefgh',
      thread_root_id,
    });
    return (await validate(dto)).map((error) => error.property);
  };

  it.each([undefined, 1, '42'])('acepta %p (también como texto del multipart)', async (value) => {
    expect(await errorsFor(value)).toEqual([]);
  });

  it.each([0, -1, 1.5, 'abc'])('rechaza %p', async (value) => {
    expect(await errorsFor(value)).toEqual(['thread_root_id']);
  });
});
