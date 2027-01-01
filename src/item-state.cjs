// A draft may be replaced only before it has been assigned a replay identity.
function stateField(kind) {
  if (["favorite", "unfavorite"].includes(kind)) return "favorite";
  if (["follow", "unfollow"].includes(kind)) return "following";
  if (["watched", "unwatched", "checkpoint", "complete"].includes(kind)) return "played";
  return null;
}

function queueDraft(pending, draft) {
  const field = stateField(draft.kind);
  const explicit = ["watched", "unwatched"].includes(draft.kind);
  const automatic = ["checkpoint", "complete"].includes(draft.kind);
  const index = pending.findLastIndex((operation) =>
    operation.targetId === draft.targetId && stateField(operation.kind) === field);
  const previous = pending[index];
  const compatible = field !== "played" || (explicit
    ? ["watched", "unwatched"].includes(previous?.kind)
    : automatic && ["checkpoint", "complete"].includes(previous?.kind));
  if (previous && !previous.sequence && compatible) pending[index] = draft;
  else pending.push(draft);
}

function stateKind(field, value) {
  return ({ played: ["unwatched", "watched"], favorite: ["unfavorite", "favorite"],
    following: ["unfollow", "follow"] })[field][Number(value)];
}

module.exports = { queueDraft, stateField, stateKind };
