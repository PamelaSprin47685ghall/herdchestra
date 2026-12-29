export const suffix = /\.(zip|tar(?:\.gz|\.bz2|\.xz)?|tgz)$/i;
export const archiveName = (name: string) => suffix.test(name);
