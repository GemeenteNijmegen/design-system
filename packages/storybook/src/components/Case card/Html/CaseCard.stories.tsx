import type { Meta, StoryObj } from '@storybook/react';
import type { StoryContext } from '@storybook/types';
import prettierBabel from 'prettier/parser-babel';
import * as prettier from 'prettier/standalone';
import * as ReactDOMServer from 'react-dom/server';
import { argTypes, CaseCardStory } from '../_CaseCard';

const meta = {
  title: 'Components/Case card/Html Implementation',
  id: 'html-case-card',
  argTypes: argTypes,
  component: CaseCardStory,
  args: {},
  decorators: [
    (Story) => (
      <div style={{ maxWidth: '360px' }}>
        <Story />
      </div>
    ),
  ],
  parameters: {
    status: {
      type: 'BETA',
    },
    docs: {
      source: {
        transform: (src: string, storyContext: StoryContext<any>): string => {
          // Ensure valid HTML in the Preview source
          const render =
            typeof storyContext.component === 'function'
              ? storyContext.component
              : typeof storyContext.component?.render === 'function'
                ? storyContext.component?.render
                : null;

          if (render) {
            return prettier.format(ReactDOMServer.renderToStaticMarkup(render(storyContext.args)), {
              parser: 'babel',
              plugins: [prettierBabel],
            });
          }
          return src;
        },
      },
    },
  },
} satisfies Meta<typeof CaseCardStory>;

export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {
  args: {
    title: 'Shrimp and Chorizo Paella',
    subtitle: 'This impressive paella is a perfect party dish and a fun meal to cook.',
    href: '#',
    archived: false,
    state: 'default',
  },
};

export const Archived: Story = {
  args: { ...Default.args, archived: true },
};

export const Hover: Story = {
  args: { ...Default.args, state: 'hover' },
};

export const FocusVisible: Story = {
  args: { ...Default.args, state: 'focus-visible' },
};

export const Active: Story = {
  args: { ...Default.args, state: 'active' },
};
