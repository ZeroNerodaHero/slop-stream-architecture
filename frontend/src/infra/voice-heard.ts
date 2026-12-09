interface HeardSeat {
  user: string;
  line: number;
  uid?: string;
}

export function uidOfSeat(seat: HeardSeat | undefined, known: string | undefined): string | undefined {
  return (typeof seat?.uid === 'string' && seat.uid) || known || undefined;
}

export function uidOfLine(seats: readonly HeardSeat[], line: number, roster: ReadonlyMap<string, string>): string | undefined {
  const seat = seats.find((s) => s.line === line);
  return seat && uidOfSeat(seat, roster.get(seat.user));
}

export function uidOfName(seats: readonly HeardSeat[], name: string, known: string | undefined): string | undefined {
  return uidOfSeat(
    seats.find((s) => s.user === name),
    known
  );
}
