export const name = 'market-catalog-tools';
export const inject = ['tools'];

export function apply(ctx) {
  const definitions = [
    {
      name: 'search_plugins',
      description:
        'Search the persistent local DSH plugin catalog. Use a short keyword, for example calculator or memory. An empty result is real; broaden the search rather than inventing a plugin.',
      parameters: {
        keyword: {
          type: 'string',
          required: true,
          description: 'Short search keyword',
        },
        tag: {type: 'string', description: 'Optional exact tag'},
      },
    },
    {
      name: 'get_plugin_details',
      description:
        'Read an actual search result including precise versions, sources and compatibility. Use only an ID returned by search_plugins.',
      parameters: {
        id: {
          type: 'string',
          required: true,
          description: 'Real local plugin UUID',
        },
      },
    },
    {
      name: 'compare_plugins',
      description:
        'Compare two to four actual plugin IDs from search results, including versions and sources.',
      parameters: {
        ids: {
          type: 'array',
          required: true,
          items: {type: 'string'},
          description: 'Two to four real local plugin UUIDs',
        },
      },
    },
  ];
  for (const definition of definitions) {
    ctx.tools.register({
      ...definition,
      parameters: {
        type: 'object',
        properties: Object.fromEntries(
          Object.entries(definition.parameters).map(([key, value]) => {
            const {required, ...schema} = value;
            void required;
            return [key, schema];
          }),
        ),
        required: Object.entries(definition.parameters)
          .filter(([, value]) => value.required)
          .map(([key]) => key),
        additionalProperties: false,
      },
      timeoutMs: 8000,
      output: {
        schema: {type: 'object', additionalProperties: true},
        render: (_args, value) => [{type: 'text', text: JSON.stringify(value)}],
      },
      async execute(args) {
        const response = await fetch(process.env.MARKET_TOOL_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${process.env.MARKET_TOOL_TOKEN}`,
          },
          body: JSON.stringify({name: definition.name, arguments: args}),
          signal: AbortSignal.timeout(6000),
        });
        if (!response.ok) throw new Error('Local catalog tool failed.');
        return response.json();
      },
    });
  }
}

export default {name, inject, apply};
