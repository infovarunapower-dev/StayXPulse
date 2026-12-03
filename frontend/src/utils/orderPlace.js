// Where a food order goes: a room (room QR) or the restaurant (Restaurant QR).
// Restaurant QR orders keep the restaurant's name in room_number, so never
// print "Room <name>" for them.
export const isRestoOrder = (o) => o && o.order_type === 'restaurant';

/** Short label: "Room 210" or "Resto · Garden Café · Table 4". */
export const orderPlace = (o) => {
  if (!o) return '';
  if (isRestoOrder(o)) {
    const name = o.outlet_name || o.room_number || 'Restaurant';
    return `Resto · ${name}${o.table_no ? ` · Table ${o.table_no}` : ''}`;
  }
  return `Room ${o.room_number}`;
};

/** Small avatar text on the mobile order cards: big line + small line. */
export const orderPlaceBadge = (o) => isRestoOrder(o)
  ? { big: o.table_no ? `T${o.table_no}`.slice(0, 5) : '🍴', small: 'Resto' }
  : { big: o.room_number, small: 'Room' };
