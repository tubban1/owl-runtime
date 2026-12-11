import {z} from "zod";

// Global desktop coordinates are macOS CoreGraphics points or Windows
// physical pixels. Never interpret a bitmap pixel as an input coordinate.
const coord=z.number().finite().min(-1_000_000).max(1_000_000);
export const desktopPointSchema=z.object({x:coord,y:coord}).strict();
export const desktopTargetSchema=z.object({
 observation_id:z.string().uuid(),
 pid:z.number().int().positive().max(0x7fffffff),
 window_id:z.string().regex(/^[0-9]{1,20}$/),
 process_start:z.string().min(1).max(48).regex(/^[0-9.]+$/),
 bounds:z.object({x:coord,y:coord,width:z.number().finite().positive().max(1_000_000),height:z.number().finite().positive().max(1_000_000)}).strict(),
}).strict();
const button=z.enum(["left","right","middle"]);
const modifiers=z.array(z.enum(["command","option","control","shift"])).max(4).refine(x=>new Set(x).size===x.length);
const common={target:desktopTargetSchema,coordinate_space:z.literal("desktop"),modifiers:modifiers.optional()};
export const desktopGestureSchema=z.discriminatedUnion("kind",[
 z.object({...common,kind:z.literal("move"),point:desktopPointSchema,dwell_ms:z.number().int().min(0).max(1000).optional()}).strict(),
 z.object({...common,kind:z.literal("scroll"),point:desktopPointSchema,delta_x:z.number().int().min(-1200).max(1200),delta_y:z.number().int().min(-1200).max(1200),unit:z.enum(["line","pixel"])}).strict(),
 z.object({...common,kind:z.literal("drag"),path:z.array(desktopPointSchema).min(2).max(32),button:button.optional(),step_ms:z.number().int().min(10).max(40).optional()}).strict(),
 z.object({...common,kind:z.literal("hold"),point:desktopPointSchema,button:button.optional(),hold_ms:z.number().int().min(20).max(1000)}).strict(),
]);
export const desktopCoordinateClickSchema=z.object({
 x:coord,y:coord,target:desktopTargetSchema.optional(),
 coordinate_space:z.literal("desktop").optional(),
 button:button.optional(),click_count:z.number().int().min(1).max(3).optional(),modifiers:modifiers.optional(),
}).strict().superRefine((v,ctx)=>{
 const extended=v.target||v.coordinate_space||v.button||v.click_count||v.modifiers||v.x<0||v.y<0;
 if(extended&&(!v.target||v.coordinate_space!=="desktop"))
  ctx.addIssue({code:"custom",message:"Extended click requires a fresh app.lifecycle(windows) target and coordinate_space=desktop."});
});
export type DesktopTarget=z.infer<typeof desktopTargetSchema>;
export type DesktopGesture=z.infer<typeof desktopGestureSchema>;
export type DesktopClickOptions=Omit<z.infer<typeof desktopCoordinateClickSchema>,"x"|"y">;
