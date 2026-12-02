// Import from GitHub page: keeps the "Add N projects" button and the
// selected count in sync with the checked repos, and handles "Select all".
(function () {
  const form = document.getElementById('importForm');
  if (!form) return;

  const boxes = [...form.querySelectorAll('.repo-check:not(:disabled)')];
  const count = document.getElementById('pickedCount');
  const button = document.getElementById('importButton');
  const selectAll = document.getElementById('selectAll');

  function update() {
    const n = boxes.filter(box => box.checked).length;
    count.textContent = n ? `${n} selected` : 'None selected';
    button.disabled = n === 0;
    button.textContent = n ? `Add ${n} project${n === 1 ? '' : 's'}` : 'Add projects';
    if (selectAll) selectAll.textContent = n === boxes.length ? 'Select none' : 'Select all';
  }

  boxes.forEach(box => box.addEventListener('change', update));

  if (selectAll) {
    selectAll.addEventListener('click', () => {
      const check = boxes.some(box => !box.checked);
      boxes.forEach(box => { box.checked = check; });
      update();
    });
  }

  form.addEventListener('submit', () => {
    button.disabled = true;
    button.textContent = 'Adding…';
  });

  update();
})();
