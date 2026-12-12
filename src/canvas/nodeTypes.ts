import type { NodeTypes } from "@xyflow/react";
import { GroupNode } from "./nodes/GroupNode";
import { ImageNode } from "./nodes/ImageNode";
import { LayerGroupNode } from "./nodes/LayerGroupNode";
import { TextNode } from "./nodes/TextNode";

/** nodeTypes 必须是稳定引用，放到组件外 */
export const nodeTypes = {
  image: ImageNode,
  text: TextNode,
  group: GroupNode,
  layerGroup: LayerGroupNode,
} satisfies NodeTypes;
