(function () {
  const confirmQueue = { current: Promise.resolve() };
  const toastLabels = {
    success: "Успішно",
    danger: "Помилка",
    warning: "Увага",
    info: "Інформація",
  };

  function getToastContainer() {
    let container = document.getElementById("toast-container");
    if (!container) {
      container = document.createElement("div");
      container.id = "toast-container";
      container.className = "toast-container";
      container.setAttribute("aria-live", "polite");
      container.setAttribute("aria-atomic", "true");
      document.body.appendChild(container);
    }
    return container;
  }

  function toast(message, type) {
    const toastType = Object.prototype.hasOwnProperty.call(toastLabels, type) ? type : "success";
    const element = document.createElement("div");
    element.className = `toast app-toast app-toast--${toastType}`;
    element.setAttribute("role", toastType === "danger" ? "alert" : "status");

    const header = document.createElement("div");
    header.className = "toast-header";
    const label = document.createElement("strong");
    label.className = "me-auto";
    label.textContent = toastLabels[toastType];
    const close = document.createElement("button");
    close.type = "button";
    close.className = "btn-close";
    close.setAttribute("data-bs-dismiss", "toast");
    close.setAttribute("aria-label", "Закрити");
    header.append(label, close);

    const body = document.createElement("div");
    body.className = "toast-body";
    body.textContent = String(message == null ? "" : message);
    element.append(header, body);
    getToastContainer().appendChild(element);

    const instance = bootstrap.Toast.getOrCreateInstance(element, {
      autohide: true,
      delay: toastType === "danger" ? 8000 : 4000,
    });
    element.addEventListener("hidden.bs.toast", () => element.remove(), { once: true });
    instance.show();
    return instance;
  }

  function confirmDialog(options) {
    const config = options || {};
    const modalElement = document.getElementById("confirmModal");
    const title = document.getElementById("confirmModalTitle");
    const message = document.getElementById("confirmModalMessage");
    const confirmButton = document.getElementById("confirmModalConfirm");
    const cancelButton = document.getElementById("confirmModalCancel");
    const variantNames = ["primary", "secondary", "success", "danger", "warning", "info"];
    const variant = variantNames.includes(config.variant) ? config.variant : "primary";

    title.textContent = config.title || "Підтвердити дію";
    message.textContent = config.message || "";
    confirmButton.textContent = config.confirmText || "Підтвердити";
    cancelButton.textContent = config.cancelText || "Назад";
    variantNames.forEach((name) => confirmButton.classList.remove(`btn-${name}`));
    confirmButton.classList.add(`btn-${variant}`);

    return new Promise((resolve) => {
      const modal = bootstrap.Modal.getOrCreateInstance(modalElement);
      let selectedResult = null;
      const onConfirm = () => {
        selectedResult = true;
        modal.hide();
      };
      const onShown = () => {
        if (variant === "danger") cancelButton.focus();
      };
      const onHidden = () => {
        confirmButton.removeEventListener("click", onConfirm);
        modalElement.removeEventListener("shown.bs.modal", onShown);
        modalElement.removeEventListener("hidden.bs.modal", onHidden);
        resolve(selectedResult === true);
      };

      confirmButton.addEventListener("click", onConfirm);
      modalElement.addEventListener("shown.bs.modal", onShown, { once: true });
      modalElement.addEventListener("hidden.bs.modal", onHidden, { once: true });
      modal.show();
    });
  }

  function showFlash() {
    const stored = sessionStorage.getItem("flash");
    if (!stored) return;
    sessionStorage.removeItem("flash");

    try {
      const flash = JSON.parse(stored);
      if (flash && flash.message) toast(flash.message, flash.type || "success");
    } catch (error) {
      console.error("Не вдалося прочитати сповіщення:", error);
    }
  }

  function flash(message, type) {
    sessionStorage.setItem("flash", JSON.stringify({
      message: String(message == null ? "" : message),
      type: type || "success",
    }));
  }

  function showFormError(form, message) {
    let error = form.querySelector(".form-error");
    if (!error) {
      error = document.createElement("div");
      error.className = "alert alert-danger form-error";
      error.setAttribute("role", "alert");
      form.prepend(error);
    }
    error.textContent = message;
    error.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  async function responseError(response) {
    const text = (await response.text()).trim();
    if (!text) return "Не вдалося зберегти. Спробуйте пізніше";
    if (text.startsWith("<")) return "Не вдалося зберегти. Спробуйте пізніше";
    try {
      const data = JSON.parse(text);
      if (data && data.error) return String(data.error);
      return "Не вдалося зберегти. Спробуйте пізніше";
    } catch (error) {
      return text;
    }
  }

  function handlePostForm(form) {
    const action = new URL(form.action, window.location.href);
    if (
      form.method.toLowerCase() !== "post"
      || form.hasAttribute("data-native")
      || form.target.toLowerCase() === "_blank"
      || action.pathname === "/login"
    ) {
      return;
    }

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (form.dataset.submitting === "true") return;
      form.dataset.submitting = "true";

      const body = new URLSearchParams(new FormData(form));
      const buttons = Array.from(form.querySelectorAll('button[type="submit"], input[type="submit"]'))
        .map((button) => ({
          element: button,
          text: button.tagName === "INPUT" ? button.value : button.textContent,
        }));
      buttons.forEach(({ element }) => {
        element.disabled = true;
        element.setAttribute("aria-busy", "true");
        if (element.tagName === "INPUT") element.value = "Збереження…";
        else element.textContent = "Збереження…";
      });

      try {
        const response = await fetch(form.action, {
          method: "POST",
          body,
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "X-Requested-With": "fetch",
          },
          credentials: "same-origin",
        });
        if (response.status === 401) {
          window.location.href = "/login";
          return;
        }
        if (response.redirected && response.ok) {
          flash(form.dataset.success || "Збережено");
          window.location.href = response.url;
          return;
        }

        showFormError(form, await responseError(response));
      } catch (error) {
        console.error(error);
        showFormError(form, "Немає зв'язку із сервером. Перевірте з'єднання");
      } finally {
        if (form.isConnected && form.dataset.submitting === "true") {
          delete form.dataset.submitting;
          buttons.forEach(({ element, text }) => {
            element.disabled = false;
            element.removeAttribute("aria-busy");
            if (element.tagName === "INPUT") element.value = text;
            else element.textContent = text;
          });
        }
      }
    });
  }

  window.ui = {
    toast(message, type = "success") {
      return toast(message, type);
    },
    flash,
    confirm(options) {
      const pending = confirmQueue.current.then(() => confirmDialog(options));
      confirmQueue.current = pending.then(() => undefined, () => undefined);
      return pending;
    },
    error(message) {
      return toast(message, "danger");
    },
  };

  function initializeUi() {
    showFlash();
    document.querySelectorAll("main form[method]").forEach(handlePostForm);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initializeUi, { once: true });
  } else {
    initializeUi();
  }
})();
