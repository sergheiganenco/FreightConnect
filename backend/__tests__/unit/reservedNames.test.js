const { isReservedName, cleanNameForNotice } = require('../../utils/reservedNames');

describe('isReservedName', () => {
  test.each([
    'FreightConnect Support', ' freight connect  SUPPORT ', 'Freight​Connect Support', 'FreightConnect',
    'FreightConnect Admin', 'Freight-Connect Official', 'FreightConnect Help Desk', 'FreightConnect Team',
    'FreightConneсt Support', 'Freightсonnect Suppоrt', 'FreightC0nnect Support', 'ＦｒｅｉｇｈｔＣｏｎｎｅｃｔ Ｓｕｐｐｏｒｔ',
    'FreightConneτ Suppορτ', 'Freight Connecт Support', 'FreightConnect Suppօrt', 'FρeightConnect Supporτ',
  ])('rejects %s', (n) => expect(isReservedName(n)).toBe(true));

  test.each(['Connect Freight LLC', 'Support Trucking', 'José Transportes', 'Müller Spedition', 'Перевозки Иванов', 'Freight Support Co', 'Admin Hauling', '', null, 42])('allows %s', (n) => expect(isReservedName(n)).toBe(false));
});

test('cleanNameForNotice keeps plain characters only', () => {
  expect(cleanNameForNotice('✅ Payment released.\nDan: x')).toBe('Payment released. Dan x');
  expect(cleanNameForNotice('🙂')).toBe('A driver');
  expect(cleanNameForNotice('a'.repeat(100))).toHaveLength(60);
});
