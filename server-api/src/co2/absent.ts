/**
 * MongoDB: an optional field that was never written is *unset*, and Prisma's
 * `{ field: null }` matches only an explicit null. "Not set or null" needs both.
 */
export const absent = (field: string) => ({
  OR: [{ [field]: null }, { [field]: { isSet: false } }],
});

/** All given fields not set (or null). */
export const allAbsent = (...fields: string[]) => ({ AND: fields.map(absent) });
