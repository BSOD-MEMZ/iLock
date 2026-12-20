/* Original iLock welcome illustration. Drawn in the admin theme's Material 3
 * color roles so it follows light/dark theme changes. The shape language is
 * intentionally close to PixelMusic's SetupScreen art (soft blobs, flat color
 * roles, a surface cut-out at the bottom) without reusing its music artwork. */
window.ILOCK_WELCOME_ART = `
<svg class="welcome-art-svg" viewBox="0 0 1200 800" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
  <defs>
    <g id="padlock">
      <path d="M-14 0 V-11 A14 14 0 0 1 14-11 V0" fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round"/>
      <rect x="-25" y="-2" width="50" height="36" rx="11" fill="currentColor"/>
      <circle cx="0" cy="13" r="5" fill="var(--md-sys-color-surface)"/>
      <rect x="-2.5" y="16" width="5" height="10" rx="2.5" fill="var(--md-sys-color-surface)"/>
    </g>
    <g id="check">
      <circle r="18" fill="currentColor"/>
      <path d="M-8 0 L-2 6 L9-7" fill="none" stroke="var(--md-sys-color-surface)" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/>
    </g>
  </defs>

  <!-- soft classroom blobs -->
  <path fill="var(--md-sys-color-primary-container)" d="M96 470C22 328 88 158 252 106C412 54 614 102 708 226C778 318 752 460 668 544C594 620 500 664 390 652C256 638 138 566 96 470Z"/>
  <path fill="var(--md-sys-color-tertiary-container)" d="M812 154C836 76 920 42 1008 58C1114 78 1172 174 1148 270C1124 368 1040 412 950 384C876 360 792 258 812 154Z"/>
  <path fill="var(--md-sys-color-secondary-container)" d="M0 574C112 540 268 570 342 652C392 706 402 762 410 800L0 800Z"/>
  <path fill="var(--md-sys-color-surface)" d="M0 704C140 664 286 690 430 722C574 754 706 694 860 662C1002 632 1118 648 1200 630V800H0Z"/>

  <!-- wall clock: the lesson starts on time -->
  <g>
    <circle cx="238" cy="176" r="60" fill="var(--md-sys-color-tertiary-container)"/>
    <circle cx="238" cy="176" r="46" fill="var(--md-sys-color-surface)"/>
    <circle cx="238" cy="104" r="11" fill="var(--md-sys-color-primary)"/>
    <path d="M238 176V142" fill="none" stroke="var(--md-sys-color-primary)" stroke-width="8" stroke-linecap="round"/>
    <path d="M238 176L266 190" fill="none" stroke="var(--md-sys-color-primary)" stroke-width="8" stroke-linecap="round"/>
    <circle cx="238" cy="176" r="7" fill="var(--md-sys-color-primary)"/>
    <circle cx="238" cy="139" r="4" fill="var(--md-sys-color-tertiary)"/>
    <circle cx="276" cy="176" r="4" fill="var(--md-sys-color-tertiary)"/>
    <circle cx="200" cy="176" r="4" fill="var(--md-sys-color-tertiary)"/>
    <circle cx="238" cy="213" r="4" fill="var(--md-sys-color-tertiary)"/>
  </g>

  <!-- dotted control links: one dashboard, every student screen -->
  <g fill="none" stroke-width="6" stroke-linecap="round" stroke-dasharray="1 19" opacity="0.66">
    <path d="M690 246C742 214 786 198 838 206" stroke="var(--md-sys-color-primary)"/>
    <path d="M686 340C738 334 778 346 814 368" stroke="var(--md-sys-color-secondary)"/>
    <path d="M658 430C746 482 882 462 1012 390" stroke="var(--md-sys-color-tertiary)"/>
  </g>

  <!-- teacher dashboard on a stand -->
  <g>
    <rect x="498" y="548" width="44" height="116" rx="22" fill="var(--md-sys-color-primary)"/>
    <rect x="432" y="660" width="176" height="26" rx="13" fill="var(--md-sys-color-primary)"/>
  </g>
  <g transform="rotate(-4 520 362)">
    <rect x="356" y="150" width="336" height="430" rx="46" fill="var(--md-sys-color-shadow)" opacity="0.10"/>
    <rect x="348" y="138" width="336" height="430" rx="46" fill="var(--md-sys-color-surface)"/>
    <rect x="372" y="162" width="288" height="382" rx="30" fill="var(--md-sys-color-primary-container)"/>
    <circle cx="400" cy="192" r="7" fill="var(--md-sys-color-tertiary)"/>
    <circle cx="422" cy="192" r="7" fill="var(--md-sys-color-secondary)"/>
    <circle cx="444" cy="192" r="7" fill="var(--md-sys-color-primary)"/>
    <use href="#padlock" transform="translate(516 338) scale(2.9)" style="color:var(--md-sys-color-primary)"/>
    <use href="#check" transform="translate(604 482) scale(1.35)" style="color:var(--md-sys-color-tertiary)"/>
    <circle cx="488" cy="520" r="5" fill="var(--md-sys-color-primary)"/>
    <circle cx="508" cy="520" r="5" fill="var(--md-sys-color-outline-variant)"/>
    <circle cx="528" cy="520" r="5" fill="var(--md-sys-color-outline-variant)"/>
  </g>

  <!-- three locked student screens -->
  <g transform="rotate(3 956 218)">
    <rect x="838" y="138" width="236" height="164" rx="26" fill="var(--md-sys-color-surface)"/>
    <rect x="856" y="156" width="200" height="118" rx="16" fill="var(--md-sys-color-secondary-container)"/>
    <use href="#padlock" transform="translate(956 208) scale(0.95)" style="color:var(--md-sys-color-secondary)"/>
    <use href="#check" transform="translate(1056 153) scale(0.9)" style="color:var(--md-sys-color-primary)"/>
  </g>
  <g transform="rotate(-3 914 396)">
    <rect x="808" y="322" width="212" height="148" rx="24" fill="var(--md-sys-color-surface)"/>
    <rect x="826" y="340" width="176" height="102" rx="15" fill="var(--md-sys-color-primary-container)"/>
    <use href="#padlock" transform="translate(914 390) scale(0.85)" style="color:var(--md-sys-color-primary)"/>
    <use href="#check" transform="translate(1002 340) scale(0.78)" style="color:var(--md-sys-color-tertiary)"/>
  </g>
  <g transform="rotate(5 1098 372)">
    <rect x="1012" y="304" width="176" height="136" rx="22" fill="var(--md-sys-color-surface)"/>
    <rect x="1028" y="320" width="144" height="92" rx="14" fill="var(--md-sys-color-tertiary-container)"/>
    <use href="#padlock" transform="translate(1100 366) scale(0.78)" style="color:var(--md-sys-color-tertiary)"/>
    <use href="#check" transform="translate(1172 321) scale(0.72)" style="color:var(--md-sys-color-secondary)"/>
  </g>

  <!-- classroom plant -->
  <g>
    <path fill="var(--md-sys-color-secondary)" d="M158 600C104 604 64 574 48 528C100 522 144 552 158 600Z"/>
    <path fill="var(--md-sys-color-tertiary)" d="M160 602C112 590 78 536 92 474C142 510 172 550 160 602Z"/>
    <path fill="var(--md-sys-color-primary)" d="M166 606C140 554 150 492 184 438C216 492 208 552 180 606Z"/>
    <path fill="var(--md-sys-color-secondary)" d="M178 602C228 596 268 550 252 486C200 516 166 552 178 602Z"/>
    <path fill="var(--md-sys-color-tertiary)" d="M180 604C228 610 268 594 292 558C244 542 202 560 180 604Z"/>
    <path fill="var(--md-sys-color-tertiary)" d="M114 616H226L208 708Q205 716 196 716H144Q135 716 132 708Z"/>
    <rect x="102" y="590" width="136" height="30" rx="15" fill="var(--md-sys-color-tertiary-container)"/>
  </g>

  <!-- books on the desk -->
  <g transform="rotate(-2 960 694)">
    <rect x="846" y="676" width="228" height="36" rx="11" fill="var(--md-sys-color-tertiary-container)"/>
    <rect x="1052" y="682" width="22" height="24" rx="5" fill="var(--md-sys-color-surface)"/>
  </g>
  <g transform="rotate(2 954 659)">
    <rect x="866" y="642" width="194" height="34" rx="11" fill="var(--md-sys-color-primary)"/>
    <rect x="1036" y="648" width="20" height="22" rx="5" fill="var(--md-sys-color-surface)"/>
  </g>
  <g transform="rotate(-3 944 624)">
    <rect x="890" y="608" width="152" height="32" rx="10" fill="var(--md-sys-color-secondary-container)"/>
    <rect x="1018" y="614" width="18" height="20" rx="4" fill="var(--md-sys-color-surface)"/>
    <rect x="974" y="600" width="12" height="42" rx="4" fill="var(--md-sys-color-tertiary)"/>
  </g>

  <!-- floating accents -->
  <g transform="translate(112 100) rotate(-12)" fill="var(--md-sys-color-primary)">
    <rect x="-7" y="-28" width="14" height="56" rx="7"/>
    <rect x="-28" y="-7" width="56" height="14" rx="7"/>
  </g>
  <circle cx="700" cy="106" r="12" fill="var(--md-sys-color-secondary)"/>
  <circle cx="748" cy="600" r="9" fill="var(--md-sys-color-tertiary)"/>
  <circle cx="1128" cy="476" r="11" fill="var(--md-sys-color-primary)"/>
  <circle cx="742" cy="462" r="6" fill="var(--md-sys-color-primary)"/>
</svg>`;
