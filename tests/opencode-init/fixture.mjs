// AIGX-owned synthetic fixture: no I/O or dependencies.
export default {
  id: "descriptor-not-provider",
  server: async () => ({ auth: { provider: "synthetic-provider" } }),
};
export const ignored = () => ({ auth: { provider: "unused-provider" } });
