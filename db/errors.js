function isFkRestrict(err) {
  return Boolean(
    err && (err.code === "ER_ROW_IS_REFERENCED_2" || err.code === "ER_ROW_IS_REFERENCED")
  );
}

module.exports = { isFkRestrict };
