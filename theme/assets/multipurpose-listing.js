/*
  <multipurpose-listing> custom element

  One instance per section. Every query is scoped to `this`, state lives on the
  element instance, and listeners are removed in disconnectedCallback, so:
    - many sections on one page work independently,
    - the Theme Editor can re-render a section (shopify:section:load) without
      leaking listeners or double-binding,
    - the script can be included by every section instance safely (guarded
      define below).
*/
(() => {
  if (customElements.get('multipurpose-listing')) return;

  const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  class MultipurposeListing extends HTMLElement {
    constructor() {
      super();
      this.onScroll = this.onScroll.bind(this);
      this.onPrev = () => this.page(-1);
      this.onNext = () => this.page(1);
      this.onKeydown = this.onKeydown.bind(this);
    }

    connectedCallback() {
      if (this.dataset.slider === 'false') return;

      this.track = this.querySelector('[data-mpl-track]');
      this.nav = this.querySelector('[data-mpl-nav]');
      this.prevButton = this.querySelector('[data-mpl-prev]');
      this.nextButton = this.querySelector('[data-mpl-next]');
      if (!this.track) return;

      // update() only reads 3 layout values, so it is cheap enough to run on
      // every scroll event; scrollend catches the final position after smooth scrolling.
      this.track.addEventListener('scroll', this.onScroll, { passive: true });
      this.track.addEventListener('scrollend', this.onScroll, { passive: true });
      this.track.addEventListener('keydown', this.onKeydown);
      this.prevButton?.addEventListener('click', this.onPrev);
      this.nextButton?.addEventListener('click', this.onNext);

      // Card count / width changes (resize, images, editor tweaks) can change
      // whether the track overflows at all.
      this.resizeObserver = new ResizeObserver(() => this.update());
      this.resizeObserver.observe(this.track);

      this.update();
    }

    disconnectedCallback() {
      this.track?.removeEventListener('scroll', this.onScroll);
      this.track?.removeEventListener('scrollend', this.onScroll);
      this.track?.removeEventListener('keydown', this.onKeydown);
      this.prevButton?.removeEventListener('click', this.onPrev);
      this.nextButton?.removeEventListener('click', this.onNext);
      this.resizeObserver?.disconnect();
    }

    onScroll() {
      this.update();
    }

    onKeydown(event) {
      // Arrow keys scroll by one card when the track itself has focus.
      if (event.target !== this.track) return;
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        this.step(event.key === 'ArrowRight' ? 1 : -1);
      } else if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        this.scrollToLeft(event.key === 'Home' ? 0 : this.maxScroll());
      }
    }

    maxScroll() {
      return this.track.scrollWidth - this.track.clientWidth;
    }

    slideWidth() {
      const slide = this.track.querySelector('.mpl__slide');
      if (!slide) return this.track.clientWidth;
      const gap = parseFloat(getComputedStyle(this.track).columnGap) || 0;
      return slide.getBoundingClientRect().width + gap;
    }

    scrollToLeft(left) {
      this.track.scrollTo({ left, behavior: reduceMotion() ? 'auto' : 'smooth' });
    }

    /** Scroll by the number of fully visible cards (a "page"). */
    page(direction) {
      const slide = this.slideWidth();
      const perPage = Math.max(1, Math.floor((this.track.clientWidth + 1) / slide));
      this.scrollToLeft(this.track.scrollLeft + direction * perPage * slide);
    }

    step(direction) {
      this.scrollToLeft(this.track.scrollLeft + direction * this.slideWidth());
    }

    update() {
      if (!this.track) return;
      const max = this.maxScroll();
      const overflows = max > 1;
      // 1px tolerance absorbs sub-pixel rounding at either end.
      const atStart = this.track.scrollLeft <= 1;
      const atEnd = this.track.scrollLeft >= max - 1;

      if (this.nav) this.nav.hidden = !overflows;
      // Only make the track a tab stop when there is something to scroll.
      if (overflows) this.track.setAttribute('tabindex', '0');
      else this.track.removeAttribute('tabindex');

      this.setDisabled(this.prevButton, atStart, this.nextButton);
      this.setDisabled(this.nextButton, atEnd, this.prevButton);
    }

    setDisabled(button, disabled, fallback) {
      if (!button || button.disabled === disabled) return;
      // Keep keyboard focus inside the control group when a focused button
      // becomes disabled at the start / end of the list.
      const hadFocus = document.activeElement === button;
      button.disabled = disabled;
      if (disabled && hadFocus && fallback && !fallback.disabled) fallback.focus();
    }
  }

  customElements.define('multipurpose-listing', MultipurposeListing);
})();
