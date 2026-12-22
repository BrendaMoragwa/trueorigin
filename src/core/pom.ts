// maven pom parsing that both the registry adapter and the scanner need

// sections whose groupId/artifactId belong to something other than the project itself
export const NOT_THE_PROJECT =
  /<(parent|dependencies|dependencyManagement|build|profiles|reporting|plugins|modules|distributionManagement|repositories|pluginRepositories|exclusions)\b[^>]*>[\s\S]*?<\/\1>/g;

export const xmlTag = (xml: string, name: string): string | undefined => new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(xml)?.[1];

/** groupId:artifactId of the pom itself. the groupId is inherited from <parent> when it isn't set */
export function pomCoordinates(pom: string): string | undefined {
  const xml = pom.replace(/<!--[\s\S]*?-->/g, '');
  const parent = /<parent>([\s\S]*?)<\/parent>/.exec(xml)?.[1];
  const own = xml.replace(NOT_THE_PROJECT, '');
  const g = xmlTag(own, 'groupId') || (parent && xmlTag(parent, 'groupId'));
  const a = xmlTag(own, 'artifactId');
  return g && a ? `${g}:${a}` : undefined;
}
