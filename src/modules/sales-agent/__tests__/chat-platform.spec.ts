import {
  channelsOfPlatform,
  platformOfChannel,
  previewOf,
  takeoverChannelOf,
} from '../internal/chat-platform';

describe('chat-platform', () => {
  it.each([
    ['telegram', 'telegram'],
    ['whatsapp', 'whatsapp'],
    ['whatsapp-web', 'whatsapp'],
    ['messenger', 'messenger'],
    ['fax', null],
  ])('el canal %s es de la plataforma %s', (channel, platform) => {
    expect(platformOfChannel(channel)).toBe(platform);
  });

  it('WhatsApp agrupa la Cloud API y el QR del escritorio', () => {
    expect(channelsOfPlatform('whatsapp').sort()).toEqual(['whatsapp', 'whatsapp-web']);
    expect(channelsOfPlatform('telegram')).toEqual(['telegram']);
  });

  it('la toma de control del QR se guarda como whatsapp (histórico)', () => {
    expect(takeoverChannelOf('whatsapp-web')).toBe('whatsapp');
    expect(takeoverChannelOf('telegram')).toBe('telegram');
    expect(takeoverChannelOf('whatsapp')).toBe('whatsapp');
  });

  it('la vista previa es una sola línea y respeta el tope', () => {
    expect(previewOf('  hola\n  mundo  ')).toBe('hola mundo');
    expect(previewOf('abcdef', 4)).toBe('abc…');
    expect(previewOf('abcd', 4)).toBe('abcd');
  });
});
