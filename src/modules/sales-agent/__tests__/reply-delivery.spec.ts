import {
  MAX_REPLY_AS_CAPTION,
  deliverReply,
  photoCaption,
  photoLogText,
  planReplyDelivery,
} from '../internal/reply-delivery';

const photo = (id: number, name = `P${id}`) => ({ product_id: id, path: `p/${id}.webp`, name });

describe('planReplyDelivery', () => {
  it('solo texto', () => {
    expect(planReplyDelivery('Hola', [])).toEqual([{ kind: 'text', text: 'Hola' }]);
  });

  it('una foto + texto corto → la foto con el texto como pie', () => {
    expect(planReplyDelivery('A $8.000', [photo(1)])).toEqual([
      { kind: 'image', photo: photo(1), caption: 'A $8.000', fallbackText: 'A $8.000' },
    ]);
  });

  it('varias fotos → cada una con su nombre, y el texto al final', () => {
    const steps = planReplyDelivery('Ambas', [photo(1, 'JAMAICA'), photo(2, 'Arándanos')]);
    expect(steps.map((step) => (step.kind === 'image' ? step.caption : step.text))).toEqual([
      'Jamaica',
      'Arándanos',
      'Ambas',
    ]);
  });

  it('texto más largo que un pie → foto con nombre y texto aparte', () => {
    const long = 'x'.repeat(MAX_REPLY_AS_CAPTION + 1);
    const steps = planReplyDelivery(long, [photo(1, 'Jamaica')]);
    expect(steps).toHaveLength(2);
    expect(steps[1]).toEqual({ kind: 'text', text: long });
  });

  it('nada que enviar', () => {
    expect(planReplyDelivery('  ', undefined)).toEqual([]);
  });
});

describe('deliverReply', () => {
  const senders = () => ({
    sendText: jest.fn().mockResolvedValue(true),
    sendImage: jest.fn().mockResolvedValue(true),
  });

  it('envía y reporta las fotos que salieron', async () => {
    const s = senders();
    const outcome = await deliverReply('A $8.000', [photo(1)], s);
    expect(s.sendImage).toHaveBeenCalledWith(photo(1), 'A $8.000');
    expect(s.sendText).not.toHaveBeenCalled();
    expect(outcome.sentPhotos).toEqual([photo(1)]);
  });

  it('si la foto con el texto falla, el texto sale solo', async () => {
    const s = senders();
    s.sendImage.mockResolvedValue(false);
    const outcome = await deliverReply('A $8.000', [photo(1)], s);
    expect(s.sendText).toHaveBeenCalledWith('A $8.000');
    expect(outcome.sentPhotos).toEqual([]);
  });

  it('si una foto lanza, se avisa y el resto sigue', async () => {
    const s = senders();
    const onError = jest.fn();
    s.sendImage.mockRejectedValueOnce(new Error('red')).mockResolvedValueOnce(true);
    const outcome = await deliverReply('Ambas', [photo(1), photo(2)], s, onError);
    expect(onError).toHaveBeenCalledWith(photo(1), expect.any(Error));
    expect(outcome.sentPhotos).toEqual([photo(2)]);
    expect(s.sendText).toHaveBeenCalledWith('Ambas');
  });
});

describe('photoCaption / photoLogText', () => {
  it('pasa a tipo oración los nombres en MAYÚSCULAS y respeta los demás', () => {
    expect(photoCaption('FLOR DE JAMAICA X LIBRA')).toBe('Flor de jamaica x libra');
    expect(photoCaption('Arándanos Deshidratados')).toBe('Arándanos Deshidratados');
    expect(photoLogText(photo(1, 'JAMAICA'))).toBe('Foto: Jamaica');
  });
});
