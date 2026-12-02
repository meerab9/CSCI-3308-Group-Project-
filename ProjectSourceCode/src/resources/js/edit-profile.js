(function () {

  const fileInput =
    document.getElementById('profile_picture');

  const preview =
    document.getElementById('avatar-preview');

  const placeholder =
    document.getElementById('avatar-placeholder');

  const MAX_BYTES =
    2 * 1024 * 1024;


  if (fileInput) {

    fileInput.addEventListener('change', () => {

      const file =
        fileInput.files[0];


      if (!file) return;


      if (file.size > MAX_BYTES) {

        alert(
          'Profile picture must be 2 MB or smaller.'
        );

        fileInput.value = '';

        return;

      }


      preview.src =
        URL.createObjectURL(file);

      preview.classList.remove('d-none');

      placeholder.classList.add('d-none');

    });

  }


  // Prevent duplicate profile prompts

  const selects =
    Array.from(
      document.querySelectorAll(
        '.prompt-select'
      )
    );


  function syncPrompts() {

    const chosen =
      selects
        .map(select => select.value)
        .filter(Boolean);


    selects.forEach(select => {

      Array.from(
        select.options
      ).forEach(option => {

        option.disabled =
          option.value !== '' &&
          option.value !== select.value &&
          chosen.includes(option.value);

      });

    });

  }


  selects.forEach(select => {

    select.addEventListener(
      'change',
      syncPrompts
    );

  });


  syncPrompts();


  // Connect / Import from GitHub leave this page: check before losing edits.

  const form =
    document.getElementById('edit-profile-form');

  let unsaved = false;

  form.addEventListener('input', () => { unsaved = true; });

  form.addEventListener('change', () => { unsaved = true; });

  document.querySelectorAll('[data-leave-check]').forEach(link => {

    link.addEventListener('click', event => {

      if (unsaved && !confirm('Leave without saving your changes?')) {
        event.preventDefault();
      }

    });

  });

})();
