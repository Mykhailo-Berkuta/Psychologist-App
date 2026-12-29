const crypto = require("crypto");
const readline = require("readline");

function readPassword() {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    if (!input.isTTY || typeof input.setRawMode !== "function") {
      reject(new Error("Запустіть команду в інтерактивному терміналі"));
      return;
    }

    readline.emitKeypressEvents(input);
    const previousRawMode = Boolean(input.isRaw);
    let password = "";
    let finished = false;

    function finish(error) {
      if (finished) return;
      finished = true;
      input.removeListener("keypress", onKeypress);
      input.setRawMode(previousRawMode);
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(password);
    }

    function onKeypress(character, key = {}) {
      if (key.ctrl && key.name === "c") {
        finish(new Error("Введення скасовано"));
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        finish();
        return;
      }
      if (key.name === "backspace") {
        password = password.slice(0, -1);
        return;
      }
      if (character && !key.ctrl && !key.meta) {
        password += character;
      }
    }

    input.setRawMode(true);
    input.resume();
    process.stdout.write("Введіть пароль (введення приховане): ");
    input.on("keypress", onKeypress);
  });
}

async function main() {
  const password = await readPassword();
  if (!password) {
    throw new Error("Пароль не може бути порожнім");
  }
  if(Buffer.byteLength(password,"utf8")>1024){console.error("Пароль не може перевищувати 1024 байти UTF-8.");process.exitCode=1;return;}
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  process.stdout.write(`scrypt$${salt.toString("hex")}$${hash.toString("hex")}\n`);
}

main().catch((err) => {
  console.error("Не вдалося створити хеш пароля. Перевірте введення та повторіть.");
  process.exitCode = 1;
});
