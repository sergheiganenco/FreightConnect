const { isReservedName } = require('../../utils/reservedNames');

describe('isReservedName', () => {
  test.each([
    'FreightConnect Support', ' freight connect  SUPPORT ', 'Freight​Connect Support', 'FreightConnect',
    'FreightConnect Admin', 'Freight-Connect Official', 'FreightConnect Help Desk', 'FreightConnect Team',
    'FreightConneсt Support', 'Freightсonnect Suppоrt', 'FreightC0nnect Support', 'ＦｒｅｉｇｈｔＣｏｎｎｅｃｔ Ｓｕｐｐｏｒｔ',
  ])('rejects %s', (n) => expect(isReservedName(n)).toBe(true));

  test.each(['Connect Freight LLC', 'Support Trucking', 'Freight Support Co', 'Admin Hauling', '', null, 42])('allows %s', (n) => expect(isReservedName(n)).toBe(false));
});
