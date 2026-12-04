import '@gemeentenijmegen/components-css';

type CaseCardState = 'default' | 'hover' | 'focus-visible' | 'active';

export const argTypes = {
  title: {
    name: 'Title',
    control: 'text',
  },
  subtitle: {
    name: 'Subtitle',
    control: 'text',
  },
  href: {
    name: 'URL',
    control: 'text',
  },
  archived: {
    name: 'Archived',
    control: 'boolean',
  },
  state: {
    name: 'State',
    control: { type: 'select' },
    options: ['default', 'hover', 'focus-visible', 'active'],
  },
};

interface CaseCardStoryProps {
  title?: string;
  subtitle?: string;
  href?: string;
  archived?: boolean;
  state?: CaseCardState;
}

export const CaseCardStory = ({ title, subtitle, href, archived, state = 'default' }: CaseCardStoryProps) => {
  const className = [
    'nijmegen-case-card',
    archived && 'nijmegen-case-card--archived',
    state !== 'default' && `nijmegen-case-card--${state}`,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={className}>
      <div className="nijmegen-case-card__wrapper">
        <div className="nijmegen-case-card__background"></div>
        <div>
          <p className="nl-paragraph nijmegen-case-card__title">{title}</p>
          <p className="nl-paragraph nijmegen-case-card__subtitle">{subtitle}</p>
        </div>
        <div className="nijmegen-case-card__footer">
          <div className="nijmegen-case-card__context"></div>
          <a className="nl-link nijmegen-case-card__action" href={href} aria-label={title}>
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="1em"
              height="1em"
              fill="none"
              viewBox="0 0 24 24"
              className="nijmegen-icon nijmegen-case-card__arrow"
              focusable="false"
              aria-hidden="true"
              shapeRendering="auto"
            >
              <path
                fill="currentColor"
                d="M12.293 5.293a1 1 0 0 1 1.414 0l6 6a1 1 0 0 1 0 1.414l-6 6a1 1 0 0 1-1.414-1.414L16.586 13H5a1 1 0 1 1 0-2h11.586l-4.293-4.293a1 1 0 0 1 0-1.414"
              ></path>
            </svg>
          </a>
        </div>
      </div>
    </div>
  );
};
