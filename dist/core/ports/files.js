/** 文件权限需显式配置，不随基础聊天权限授予。 */
export const filePermissions = Object.freeze(['file.read', 'file.write', 'file.send', 'file.delete']);
export function sameFileRefs(left = [], right = []) {
    return left.length === right.length && left.every((file, index) => file.id === right[index]?.id);
}
