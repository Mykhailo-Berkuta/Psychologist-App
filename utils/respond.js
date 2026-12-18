const SERVER_ERROR_MESSAGE = "Внутрішня помилка сервера. Спробуйте пізніше.";

function serverError(res, err, context, asJson) {
  console.error(`${context}:`, err);
  if (res.headersSent) return;

  if (asJson) {
    return res.status(500).json({ error: SERVER_ERROR_MESSAGE });
  }
  return res.status(500).send(SERVER_ERROR_MESSAGE);
}

module.exports = { serverError };
